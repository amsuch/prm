import { useState, useEffect, useCallback, useRef } from "react";
import { supabase } from "@/lib/supabase";
import { useSession } from "@/lib/auth/ctx";
import type { QuickAddPlaceRef } from "@/lib/quickAdd";

export type QuickAddLookups = {
  places: QuickAddPlaceRef[];
  categories: string[];
};

const EMPTY: QuickAddLookups = { places: [], categories: [] };

/**
 * Places and place categories the Quick Add parser matches against.
 * Fetched only while `enabled` (the sheet is open), so screens that mount
 * the sheet don't pay for it up front.
 */
export function useQuickAddLookups(enabled: boolean) {
  const { session } = useSession();
  const userId = session?.user?.id;
  const [data, setData] = useState<QuickAddLookups>(EMPTY);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const abortRef = useRef<AbortController | null>(null);

  const refetch = useCallback(async () => {
    if (!userId) return;
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;

    try {
      const [placesRes, categoriesRes] = await Promise.all([
        supabase
          .from("entities")
          .select("id, name")
          .eq("user_id", userId)
          .eq("is_archived", false)
          .abortSignal(controller.signal),
        supabase
          .from("entity_categories")
          .select("name")
          .or(`user_id.is.null,user_id.eq.${userId}`)
          .abortSignal(controller.signal),
      ]);
      if (controller.signal.aborted) return;
      if (placesRes.error) throw placesRes.error;
      if (categoriesRes.error) throw categoriesRes.error;

      setData({
        places: (placesRes.data as unknown as QuickAddPlaceRef[]) ?? [],
        categories: ((categoriesRes.data as unknown as { name: string }[]) ?? []).map((c) => c.name),
      });
      setError(null);
    } catch (err) {
      if (controller.signal.aborted) return;
      setError(err instanceof Error ? err.message : "Failed to load places");
    } finally {
      if (!controller.signal.aborted) setIsLoading(false);
    }
  }, [userId]);

  useEffect(() => {
    if (enabled) refetch();
    return () => abortRef.current?.abort();
  }, [enabled, refetch]);

  return { data, isLoading, error, refetch };
}
