// Changes made to a saved view while looking at it, before they are saved.
//
// A change to a view's filter, layout, grouping, sorting or fields shows at once but is not written to the
// view. It is held here, as the settings that differ from what is saved, until the person clicks Save.
// Leaving the view drops it. It has no screen code in it, so the rule can be tested on its own.
import type { ViewConfig } from '@shared/types';

/** One value written the same way every time, whatever order its keys were made in, so equal settings compare equal. */
function stable(value: unknown): string {
  return JSON.stringify(value, (_key, v: unknown) =>
    v && typeof v === 'object' && !Array.isArray(v)
      ? Object.fromEntries(Object.entries(v as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : v,
  );
}

/**
 * The part of `draft` that differs from what is saved. It is empty when the view is back to its saved
 * settings, whether nothing was touched or a change was undone by hand, and then there is nothing to save.
 */
export function draftChanges(saved: ViewConfig, draft: Partial<ViewConfig>): Partial<ViewConfig> {
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(draft) as (keyof ViewConfig)[]) {
    if (draft[key] === undefined) continue;
    if (stable(draft[key]) !== stable(saved[key])) out[key] = draft[key];
  }
  return out as Partial<ViewConfig>;
}
