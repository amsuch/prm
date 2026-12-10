import { View, Text, Pressable } from "react-native";
import { Ionicons } from "@expo/vector-icons";
import { Colors } from "@/constants/colors";
import { describeItem, type QuickAddItem } from "@/lib/quickAdd";

type QuickAddPreviewRowProps = {
  item: QuickAddItem;
  /** Set when this line looks like something the user already has. */
  duplicateOf?: string;
  /** Duplicates are skipped unless the user taps to include them. */
  included: boolean;
  onToggle?: () => void;
};

function kindMeta(item: QuickAddItem): { icon: keyof typeof Ionicons.glyphMap; label: string } {
  switch (item.kind) {
    case "person":
      return { icon: "person-outline", label: "Contact" };
    case "place_person":
      return { icon: "people-outline", label: `Person at ${item.place.name}` };
    case "linkedin":
      return { icon: "logo-linkedin", label: "LinkedIn lookup" };
    case "place":
      return { icon: "location-outline", label: "Place" };
  }
}

function details(item: QuickAddItem): string[] {
  switch (item.kind) {
    case "person": {
      const role = [item.jobTitle, item.company].filter(Boolean).join(" at ");
      return [
        role,
        item.email,
        item.phone,
        ...item.urls.map((u) => u.label),
        item.notes ? `note: ${item.notes}` : null,
      ].filter(Boolean) as string[];
    }
    case "place_person":
      return [item.role, item.notes ? `note: ${item.notes}` : null].filter(Boolean) as string[];
    case "linkedin":
      return ["Fetches the profile in the background and creates the contact"];
    case "place":
      return [
        item.category,
        item.address,
        item.phone,
        item.website?.replace(/^https?:\/\/(www\.)?/, ""),
        item.mapsUrl ? (item.address ? "Google Maps link" : "address from Google Maps link") : null,
        item.notes ? `note: ${item.notes}` : null,
      ].filter(Boolean) as string[];
  }
}

export function QuickAddPreviewRow({ item, duplicateOf, included, onToggle }: QuickAddPreviewRowProps) {
  const { icon, label } = kindMeta(item);
  const lines = details(item);
  const skipped = !!duplicateOf && !included;

  return (
    <Pressable
      onPress={duplicateOf ? onToggle : undefined}
      disabled={!duplicateOf}
      className={`flex-row items-start px-3 py-2.5 ${duplicateOf ? "active:bg-stone-100 dark:active:bg-stone-800" : ""}`}
      style={{ opacity: skipped ? 0.55 : 1 }}
    >
      <View className="mt-0.5 h-8 w-8 items-center justify-center rounded-full bg-indigo-50 dark:bg-indigo-950">
        <Ionicons name={icon} size={16} color={Colors.brand[600]} />
      </View>
      <View className="ml-3 flex-1">
        <View className="flex-row items-center">
          <Text
            className={`flex-shrink text-base font-medium text-stone-900 dark:text-stone-100 ${skipped ? "line-through" : ""}`}
            numberOfLines={1}
          >
            {describeItem(item)}
          </Text>
          <Text className="ml-2 text-xs text-stone-400 dark:text-stone-500" numberOfLines={1}>
            {label}
          </Text>
        </View>
        {lines.length > 0 && (
          <Text className="mt-0.5 text-sm text-stone-500 dark:text-stone-400" numberOfLines={2}>
            {lines.join(" · ")}
          </Text>
        )}
        {duplicateOf && (
          <View className="mt-1 flex-row items-center">
            <Ionicons name="alert-circle" size={13} color={Colors.warning} />
            <Text className="ml-1 text-xs text-amber-600 dark:text-amber-400">
              {included ? `You already have ${duplicateOf}. Will add anyway. Tap to skip.` : `You already have ${duplicateOf}. Skipped. Tap to add anyway.`}
            </Text>
          </View>
        )}
      </View>
    </Pressable>
  );
}
