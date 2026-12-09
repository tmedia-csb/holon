// How a list of tasks is laid out as rows: which tasks show, which of them get an arrow, and how many tasks
// the view selects. It has no screen code in it, so the rule can be tested on its own.
import type { ID, Task } from '@shared/types';

export interface Row {
  task: Task;
  level: number;
  /** Shown to give other rows a place, or because its parent was opened. The view does not itself select it. */
  context: boolean;
  hasKids: boolean;
  expanded: boolean;
  /** Its arrow opens subtasks the view leaves out: closed ones, or ones the filter does not select. Such a row starts shut. */
  reveal: boolean;
}

export interface RowsInput {
  /** The tasks to start from, in order. */
  roots: Task[];
  /** Every task's subtasks as this person can see them, in order. */
  children: Map<ID | null, Task[]>;
  /** In a nested list: the tasks the view selects, plus the tasks above them. Null in a flat list or on a board. */
  visible: Set<ID> | null;
  /** The tasks the view selects. */
  matched: Set<ID>;
  /** Tasks whose subtasks were folded away by hand. Everything else with subtasks in the view starts open. */
  collapsed: Record<string, boolean>;
  /** Tasks whose arrow was opened to show subtasks the view leaves out. These start shut. */
  revealed: Record<string, boolean>;
  sort: (list: Task[]) => Task[];
}

/**
 * In a nested list every task with subtasks gets an arrow.
 *
 * - When some of its subtasks are in the view, the arrow starts open and shows those. Its other subtasks stay
 *   out of sight, as the view asks.
 * - When none of them is in the view (they are all closed and the view hides closed tasks, or none matches the
 *   filter), the arrow starts shut. Opening it shows all of them, and everything under them.
 *
 * Tasks shown the second way are not selected by the view, so they are never counted: had the view selected
 * anything under such a task, the tasks above it would be in `visible` and the first rule would apply.
 */
export function buildRows({ roots, children, visible, matched, collapsed, revealed, sort }: RowsInput): { rows: Row[]; count: number } {
  const rows: Row[] = [];
  let count = 0;
  // `opened` is true underneath a task whose arrow was opened the second way.
  const walk = (task: Task, level: number, opened: boolean) => {
    const own = children.get(task.id) ?? [];
    const kids = opened ? sort(own) : visible ? sort(own.filter((k) => visible.has(k.id))) : [];
    const reveal = !opened && visible !== null && kids.length === 0 && own.length > 0;
    const below = reveal ? sort(own) : kids;
    const expanded = reveal ? !!revealed[task.id] : kids.length > 0 && !collapsed[task.id];
    const isContext = !matched.has(task.id);
    if (!isContext) count++;
    rows.push({ task, level, context: isContext, hasKids: below.length > 0, expanded, reveal });
    if (expanded) for (const k of below) walk(k, level + 1, opened || reveal);
    else if (kids.length > 0 && !opened) {
      // Count matches hidden inside a collapsed task so the section's number stays true.
      const tally = (t: Task) => {
        for (const k of (children.get(t.id) ?? []).filter((x) => visible!.has(x.id))) {
          if (matched.has(k.id)) count++;
          tally(k);
        }
      };
      tally(task);
    }
  };
  for (const r of roots) walk(r, 0, false);
  return { rows, count };
}
