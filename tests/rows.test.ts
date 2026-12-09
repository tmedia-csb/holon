// Tests for how a list is laid out as rows: which tasks show, and which of them can be opened.
//
// The rule under test: in a nested list, a task that has subtasks always has an arrow.
import { describe, expect, it } from 'vitest';
import type { ID, Task } from '../shared/types';
import { buildRows, type Row } from '../src/lib/rows';

/** A task with only what the layout reads. */
const task = (id: string, parent_id: string | null = null): Task => ({ id, parent_id, title: id }) as unknown as Task;

/**
 * A small outline, written as "child: parent" pairs:
 *
 *   log            every subtask closed
 *     entry-1
 *     entry-2
 *       detail     a subtask of a closed subtask
 *   project        one open subtask, one closed
 *     open-step
 *     done-step
 *   single         no subtasks
 */
const PARENT: Record<string, string | null> = {
  log: null, 'entry-1': 'log', 'entry-2': 'log', detail: 'entry-2',
  project: null, 'open-step': 'project', 'done-step': 'project',
  single: null,
};
const TASKS = Object.entries(PARENT).map(([id, parent]) => task(id, parent));
const CHILDREN = new Map<ID | null, Task[]>();
for (const t of TASKS) CHILDREN.set(t.parent_id, [...(CHILDREN.get(t.parent_id) ?? []), t]);

/** What a view that hides closed tasks selects from the outline above. */
const OPEN = new Set(['log', 'project', 'open-step', 'single']);

function layout(options: { matched?: Set<string>; visible?: Set<string> | null; collapsed?: Record<string, boolean>; revealed?: Record<string, boolean> } = {}) {
  const matched = options.matched ?? OPEN;
  const visible = options.visible === undefined ? matched : options.visible;
  const roots = visible
    ? TASKS.filter((t) => visible.has(t.id) && !(t.parent_id && visible.has(t.parent_id)))
    : TASKS.filter((t) => matched.has(t.id));
  return buildRows({ roots, children: CHILDREN, visible, matched, collapsed: options.collapsed ?? {}, revealed: options.revealed ?? {}, sort: (list) => list });
}

const shown = (rows: Row[]) => rows.map((r) => `${'  '.repeat(r.level)}${r.task.id}`);
const row = (rows: Row[], id: string) => rows.find((r) => r.task.id === id)!;

describe('rows: which tasks can be opened', () => {
  it('gives an arrow to a task whose subtasks are all left out by the view, and starts it shut', () => {
    const { rows, count } = layout();
    expect(shown(rows)).toEqual(['log', 'project', '  open-step', 'single']);
    expect(row(rows, 'log')).toMatchObject({ hasKids: true, expanded: false, reveal: true });
    expect(count).toBe(4);
  });

  it('opens such a task to everything under it, at every level, without counting any of it', () => {
    const { rows, count } = layout({ revealed: { log: true } });
    expect(shown(rows)).toEqual(['log', '  entry-1', '  entry-2', '    detail', 'project', '  open-step', 'single']);
    // A subtask shown this way can be opened and shut like any other.
    expect(row(rows, 'entry-2')).toMatchObject({ hasKids: true, expanded: true, reveal: false, context: true });
    expect(row(rows, 'entry-1')).toMatchObject({ hasKids: false, context: true });
    // The view still selects four tasks. The three shown under the log are not among them.
    expect(count).toBe(4);

    const shut = layout({ revealed: { log: true }, collapsed: { 'entry-2': true } });
    expect(shown(shut.rows)).toEqual(['log', '  entry-1', '  entry-2', 'project', '  open-step', 'single']);
    expect(row(shut.rows, 'entry-2')).toMatchObject({ hasKids: true, expanded: false });
    expect(shut.count).toBe(4);
  });

  it('keeps showing only the subtasks in the view when a task has some there', () => {
    const { rows } = layout({ revealed: { project: true } });
    expect(row(rows, 'project')).toMatchObject({ hasKids: true, expanded: true, reveal: false });
    expect(shown(rows)).not.toContain('  done-step');
  });

  it('starts a task with subtasks in the view open, and counts what a folded one hides', () => {
    const open = layout();
    expect(row(open.rows, 'project')).toMatchObject({ expanded: true, context: false });
    const folded = layout({ collapsed: { project: true } });
    expect(shown(folded.rows)).toEqual(['log', 'project', 'single']);
    expect(row(folded.rows, 'project')).toMatchObject({ hasKids: true, expanded: false });
    expect(folded.count).toBe(4);
  });

  it('gives no arrow to a task without subtasks', () => {
    expect(row(layout().rows, 'single')).toMatchObject({ hasKids: false, expanded: false, reveal: false });
    expect(row(layout({ revealed: { single: true } }).rows, 'single')).toMatchObject({ hasKids: false, expanded: false });
  });

  it('does the same when the filter, not the closed state, is what leaves the subtasks out', () => {
    // A view that selects only "project": its subtasks do not match the filter.
    const only = new Set(['project']);
    const before = layout({ matched: only });
    expect(shown(before.rows)).toEqual(['project']);
    expect(row(before.rows, 'project')).toMatchObject({ hasKids: true, expanded: false, reveal: true });
    const after = layout({ matched: only, revealed: { project: true } });
    expect(shown(after.rows)).toEqual(['project', '  open-step', '  done-step']);
    expect(after.count).toBe(1);
  });

  it('shows a task above a match as context, open, with only the way down to the match', () => {
    // The view selects "detail" alone. The tasks above it show so that it has a place.
    const matched = new Set(['detail']);
    const visible = new Set(['detail', 'entry-2', 'log']);
    const { rows, count } = layout({ matched, visible });
    expect(shown(rows)).toEqual(['log', '  entry-2', '    detail']);
    expect(row(rows, 'log')).toMatchObject({ context: true, expanded: true, reveal: false });
    expect(row(rows, 'detail')).toMatchObject({ context: false });
    expect(count).toBe(1);
  });

  it('nests nothing in a flat list, so nothing there has an arrow', () => {
    const { rows, count } = layout({ visible: null, revealed: { log: true } });
    expect(shown(rows)).toEqual(['log', 'project', 'open-step', 'single']);
    expect(rows.every((r) => !r.hasKids && !r.expanded && !r.reveal)).toBe(true);
    expect(count).toBe(4);
  });
});
