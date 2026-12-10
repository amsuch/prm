import { useState, useMemo, useEffect, useRef, useCallback } from "react";
import {
  View,
  Text,
  TextInput,
  Pressable,
  Modal,
  ScrollView,
  KeyboardAvoidingView,
  Platform,
  ActivityIndicator,
} from "react-native";
import { useRouter } from "expo-router";
import { Ionicons } from "@expo/vector-icons";
import { Colors } from "@/constants/colors";
import { useSession } from "@/lib/auth/ctx";
import { useDebounce } from "@/hooks/useDebounce";
import { useQuickAddLookups } from "@/hooks/useQuickAddLookups";
import {
  parseQuickAddText,
  quickAddLineKey,
  findExistingContacts,
  findPlaceByName,
  personKey,
  saveQuickAddItems,
  describeItem,
  type QuickAddItem,
  type QuickAddMode,
  type QuickAddPlaceRef,
  type QuickAddResult,
} from "@/lib/quickAdd";
import { QuickAddPreviewRow } from "./QuickAddPreviewRow";

type QuickAddSheetProps = {
  visible: boolean;
  onClose: () => void;
  /** What a plain line means when the sheet opens. */
  initialMode?: QuickAddMode;
  /** Add people to this place instead of creating contacts. */
  place?: QuickAddPlaceRef;
  /** Called after a save that added at least one record. */
  onAdded?: (results: QuickAddResult[]) => void;
};

type RecentEntry = {
  id: string;
  status: "added" | "failed" | "skipped";
  label: string;
  detail?: string;
  route?: string | null;
};

const PLACEHOLDERS: Record<QuickAddMode | "place_people", string> = {
  person: "Jane Doe from Acme as CTO, jane@acme.com\nSarah, waitress at Joe's Diner\nor paste LinkedIn links, one per line",
  place: "Joe's Diner (Restaurant), 123 Main St\nor paste a Google Maps link",
  place_people: "Sarah, waitress\nBob as cook",
};

const HINT =
  Platform.OS === "web"
    ? "Enter adds · Shift+Enter for a new line · paste a list to add many"
    : "Return adds · paste a list to add many at once";

let recentCounter = 0;

export function QuickAddSheet({
  visible,
  onClose,
  initialMode = "person",
  place,
  onAdded,
}: QuickAddSheetProps) {
  const router = useRouter();
  const { session } = useSession();
  const userId = session?.user?.id;
  const inputRef = useRef<TextInput>(null);

  const [mode, setMode] = useState<QuickAddMode>(initialMode);
  const [text, setText] = useState("");
  const [isSaving, setIsSaving] = useState(false);
  const [recent, setRecent] = useState<RecentEntry[]>([]);
  const [existing, setExisting] = useState<Map<string, string>>(new Map());
  const [forceInclude, setForceInclude] = useState<Set<string>>(new Set());
  const checkedFirstNames = useRef<Set<string>>(new Set());

  const { data: lookups, refetch: refetchLookups } = useQuickAddLookups(visible);

  useEffect(() => {
    if (visible) setMode(initialMode);
  }, [visible, initialMode]);

  const ctx = useMemo(
    () => ({ mode, places: lookups.places, categories: lookups.categories, place }),
    [mode, lookups.places, lookups.categories, place],
  );

  const items = useMemo(() => parseQuickAddText(text, ctx), [text, ctx]);

  // Look up possible duplicate contacts once typing pauses.
  const debouncedItems = useDebounce(items, 400);
  useEffect(() => {
    if (!userId || !visible) return;
    const people = debouncedItems
      .filter((i): i is Extract<QuickAddItem, { kind: "person" }> => i.kind === "person")
      .filter((p) => !checkedFirstNames.current.has(p.firstName.toLowerCase()));
    if (people.length === 0) return;
    for (const p of people) checkedFirstNames.current.add(p.firstName.toLowerCase());

    let cancelled = false;
    findExistingContacts(userId, people).then((found) => {
      if (cancelled || found.size === 0) return;
      setExisting((prev) => new Map([...prev, ...found]));
    });
    return () => {
      cancelled = true;
    };
  }, [debouncedItems, userId, visible]);

  const duplicateOf = useCallback(
    (item: QuickAddItem): string | undefined => {
      if (item.kind === "person" && existing.has(personKey(item.firstName, item.lastName))) {
        return describeItem(item);
      }
      if (item.kind === "place" && item.name) {
        const match = findPlaceByName(item.name, lookups.places);
        if (match) return match.name;
      }
      return undefined;
    },
    [existing, lookups.places],
  );

  const toSave = items.filter((i) => !duplicateOf(i) || forceInclude.has(i.key));
  const skipped = items.filter((i) => duplicateOf(i) && !forceInclude.has(i.key));

  const toggleInclude = (key: string) => {
    setForceInclude((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const refocus = () => setTimeout(() => inputRef.current?.focus(), 50);

  const handleSubmit = async () => {
    if (!userId || isSaving) return;
    if (toSave.length === 0) {
      refocus();
      return;
    }

    setIsSaving(true);
    try {
      const results = await saveQuickAddItems(userId, toSave);

      // Leave failed lines in the box so they can be fixed and retried.
      const failedKeys = new Set(results.filter((r) => r.status === "failed").map((r) => r.item.key));
      setText(
        text
          .split(/\r?\n/)
          .filter((line) => failedKeys.has(quickAddLineKey(line)))
          .join("\n"),
      );
      setForceInclude(new Set());

      // Newly added people count as existing for the rest of this session.
      setExisting((prev) => {
        const next = new Map(prev);
        for (const r of results) {
          if (r.status === "added" && r.item.kind === "person" && r.route) {
            next.set(personKey(r.item.firstName, r.item.lastName), r.route.replace("/contact/", ""));
          }
        }
        return next;
      });

      const entries: RecentEntry[] = [
        ...results.map((r): RecentEntry => ({
          id: `r${recentCounter++}`,
          status: r.status,
          label: r.label,
          route: r.status === "added" ? r.route : null,
          detail:
            r.status === "failed"
              ? r.error
              : r.item.kind === "linkedin"
                ? "Looking up in the background"
                : r.item.kind === "place_person"
                  ? `Added to ${r.item.place.name}`
                  : undefined,
        })),
        ...skipped.map((i): RecentEntry => ({
          id: `r${recentCounter++}`,
          status: "skipped",
          label: describeItem(i),
          detail: "Already exists",
        })),
      ];
      setRecent((prev) => [...entries, ...prev].slice(0, 20));

      const added = results.filter((r) => r.status === "added");
      if (added.some((r) => r.item.kind === "place")) refetchLookups();
      if (added.length > 0) onAdded?.(results);
    } finally {
      setIsSaving(false);
      refocus();
    }
  };

  const handleClose = () => {
    setText("");
    setRecent([]);
    setForceInclude(new Set());
    onClose();
  };

  const openRoute = (route: string) => {
    handleClose();
    router.push(route as never);
  };

  /** Hand the first line to the full form, for fields Quick Add doesn't cover. */
  const openFullForm = () => {
    const first = items[0];
    const params: Record<string, string> = {};
    let pathname = mode === "place" ? "/entity/new" : "/contact/new";

    if (first?.kind === "person") {
      pathname = "/contact/new";
      Object.assign(params, {
        first_name: first.firstName,
        last_name: first.lastName ?? "",
        company: first.company ?? "",
        job_title: first.jobTitle ?? "",
        email: first.email ?? "",
        phone: first.phone ?? "",
        notes: first.notes ?? "",
      });
    } else if (first?.kind === "linkedin") {
      pathname = "/contact/new";
      params.linkedin = first.url;
    } else if (first?.kind === "place") {
      pathname = "/entity/new";
      Object.assign(params, {
        name: first.name ?? "",
        category: first.category ?? "",
        address: first.address ?? "",
        phone: first.phone ?? "",
        website: first.website ?? "",
        notes: first.notes ?? "",
        maps: first.mapsUrl ?? "",
      });
    }

    for (const k of Object.keys(params)) if (!params[k]) delete params[k];
    handleClose();
    router.push({ pathname, params } as never);
  };

  const placeholder = place ? PLACEHOLDERS.place_people : PLACEHOLDERS[mode];
  const title = place ? `Add people to ${place.name}` : "Quick add";

  return (
    <Modal visible={visible} animationType="slide" transparent onRequestClose={handleClose}>
      <KeyboardAvoidingView
        behavior={Platform.OS === "ios" ? "padding" : "height"}
        className="flex-1 justify-end bg-black/40"
      >
        <Pressable className="flex-1" onPress={handleClose} accessibilityLabel="Close quick add" />
        <View className="max-h-[90%] rounded-t-2xl bg-white px-4 pb-8 pt-5 shadow-lg dark:bg-stone-900">
          {/* Header */}
          <View className="mb-3 flex-row items-center justify-between">
            <Text className="flex-1 text-lg font-semibold text-stone-900 dark:text-stone-100" numberOfLines={1}>
              {title}
            </Text>
            <Pressable onPress={handleClose} hitSlop={8} accessibilityLabel="Close">
              <Ionicons name="close" size={24} color={Colors.gray[500]} />
            </Pressable>
          </View>

          {/* Person / Place switch */}
          {!place && (
            <View className="mb-3 flex-row rounded-xl bg-stone-100 p-1 dark:bg-stone-800">
              {(["person", "place"] as const).map((m) => (
                <Pressable
                  key={m}
                  onPress={() => {
                    setMode(m);
                    refocus();
                  }}
                  className={`flex-1 flex-row items-center justify-center rounded-lg py-2 ${
                    mode === m ? "bg-white shadow-sm dark:bg-stone-700" : ""
                  }`}
                >
                  <Ionicons
                    name={m === "person" ? "person-outline" : "location-outline"}
                    size={15}
                    color={mode === m ? Colors.brand[600] : Colors.gray[500]}
                  />
                  <Text
                    className={`ml-1.5 text-sm font-medium ${
                      mode === m ? "text-indigo-700 dark:text-indigo-300" : "text-stone-500 dark:text-stone-400"
                    }`}
                  >
                    {m === "person" ? "Person" : "Place"}
                  </Text>
                </Pressable>
              ))}
            </View>
          )}

          {/* Input */}
          <TextInput
            ref={inputRef}
            testID="quick-add-input"
            className="rounded-xl border border-stone-200 bg-stone-50 px-4 py-3 text-base text-stone-900 dark:border-stone-700 dark:bg-stone-800 dark:text-stone-100"
            placeholder={placeholder}
            placeholderTextColor={Colors.gray[400]}
            value={text}
            onChangeText={setText}
            onSubmitEditing={handleSubmit}
            multiline
            blurOnSubmit
            submitBehavior="submit"
            returnKeyType="done"
            autoFocus
            autoCorrect={false}
            autoCapitalize="words"
            style={{ minHeight: 76, maxHeight: 160, textAlignVertical: "top" }}
          />
          <Text className="mt-1.5 text-xs text-stone-400 dark:text-stone-500">{HINT}</Text>

          <ScrollView
            className="mt-2"
            style={{ maxHeight: 320 }}
            keyboardShouldPersistTaps="handled"
          >
            {/* Live preview of what will be created */}
            {items.length > 0 && (
              <View className="rounded-xl border border-stone-100 dark:border-stone-800">
                {items.map((item, idx) => (
                  <View key={item.key}>
                    {idx > 0 && <View className="h-px bg-stone-100 dark:bg-stone-800" />}
                    <QuickAddPreviewRow
                      item={item}
                      duplicateOf={duplicateOf(item)}
                      included={forceInclude.has(item.key)}
                      onToggle={() => toggleInclude(item.key)}
                    />
                  </View>
                ))}
              </View>
            )}

            {/* What this session added */}
            {recent.length > 0 && (
              <View className="mt-3">
                <Text className="mb-1 text-xs font-semibold uppercase tracking-wider text-stone-400 dark:text-stone-500">
                  Just now
                </Text>
                {recent.map((r) => (
                  <View key={r.id} className="flex-row items-center py-1.5">
                    <Ionicons
                      name={r.status === "added" ? "checkmark-circle" : r.status === "failed" ? "close-circle" : "remove-circle"}
                      size={16}
                      color={r.status === "added" ? Colors.success : r.status === "failed" ? Colors.error : Colors.gray[400]}
                    />
                    <View className="ml-2 flex-1">
                      <Text className="text-sm text-stone-900 dark:text-stone-100" numberOfLines={1}>
                        {r.label}
                      </Text>
                      {r.detail && (
                        <Text
                          className={`text-xs ${r.status === "failed" ? "text-red-500" : "text-stone-500 dark:text-stone-400"}`}
                          numberOfLines={2}
                        >
                          {r.detail}
                        </Text>
                      )}
                    </View>
                    {r.route && (
                      <Pressable onPress={() => openRoute(r.route!)} hitSlop={8} className="ml-2">
                        <Text className="text-sm font-medium text-indigo-600 dark:text-indigo-400">View</Text>
                      </Pressable>
                    )}
                  </View>
                ))}
              </View>
            )}
          </ScrollView>

          {/* Actions */}
          <View className="mt-3 flex-row items-center">
            {!place && (
              <Pressable onPress={openFullForm} hitSlop={8} className="mr-4 py-2">
                <Text className="text-sm font-medium text-stone-500 dark:text-stone-400">More fields</Text>
              </Pressable>
            )}
            <Pressable
              onPress={handleSubmit}
              disabled={isSaving || toSave.length === 0}
              className="flex-1 flex-row items-center justify-center rounded-xl bg-indigo-600 py-3.5 active:bg-indigo-700"
              style={{ opacity: isSaving || toSave.length === 0 ? 0.5 : 1 }}
            >
              {isSaving ? (
                <ActivityIndicator size="small" color={Colors.white} />
              ) : (
                <>
                  <Ionicons name="add-circle" size={18} color={Colors.white} />
                  <Text className="ml-2 text-base font-semibold text-white">
                    {toSave.length > 1 ? `Add ${toSave.length}` : "Add"}
                  </Text>
                </>
              )}
            </Pressable>
          </View>
        </View>
      </KeyboardAvoidingView>
    </Modal>
  );
}
