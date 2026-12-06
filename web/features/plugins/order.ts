// Stable ordering for the plugin list.
//
// Enabling/disabling used to change `status`, and the list was sorted by
// status (enabled before disabled) and by "NEW" — so flipping a switch moved
// the card under the cursor. The order here is intentionally independent of
// every field a toggle changes. Only genuinely broken plugins are grouped at
// the top; within a group the id is the stable key.
const PROBLEM_BUCKET: Record<string, number> = { incompatible: 0, error: 1 };
const NORMAL_BUCKET = 2;

export interface PluginOrderItem {
  id: number | string;
  status?: string;
}

function bucket(plugin: PluginOrderItem): number {
  return PROBLEM_BUCKET[plugin?.status ?? ''] ?? NORMAL_BUCKET;
}

/** Sort a copy; never mutates the registry's array. */
export function orderPlugins<T extends PluginOrderItem>(plugins: readonly T[]): T[] {
  return [...plugins].sort((a, b) => (
    bucket(a) - bucket(b) || String(a.id).localeCompare(String(b.id))
  ));
}
