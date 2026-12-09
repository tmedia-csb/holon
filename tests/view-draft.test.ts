// Tests for the changes held against a saved view before they are saved.
//
// The rule under test: there is something to save only while the view differs from its saved settings.
import { describe, expect, it } from 'vitest';
import type { FilterGroup, ViewConfig } from '../shared/types';
import { draftChanges } from '../src/lib/view-draft';

const filter = (...conditions: FilterGroup['conditions']): FilterGroup => ({ combinator: 'and', conditions });

const SAVED: ViewConfig = {
  layout: 'list',
  filter: filter({ field: 'assignee', op: 'is', value: '@me' }),
  inherit_parent_filter: true,
  group_by: null,
  sort: [{ field: 'due_date', dir: 'asc' }],
  show_closed: false,
  hierarchy: 'tree',
  visible_fields: ['assignee', 'due_date'],
};

describe('view draft: what there is to save', () => {
  it('has nothing to save when nothing was changed', () => {
    expect(draftChanges(SAVED, {})).toEqual({});
  });

  it('holds a changed filter, and only the filter', () => {
    const narrowed = filter({ field: 'assignee', op: 'is', value: '@me' }, { field: 'status', op: 'is', value: 'blocked' });
    expect(draftChanges(SAVED, { filter: narrowed })).toEqual({ filter: narrowed });
  });

  it('has nothing to save once a change is undone by hand', () => {
    // The same filter, built again from scratch with its keys in another order.
    const again = { conditions: [{ value: '@me', op: 'is', field: 'assignee' }], combinator: 'and' } as FilterGroup;
    expect(draftChanges(SAVED, { filter: again })).toEqual({});
    // Shown closed tasks, then hid them again.
    expect(draftChanges(SAVED, { show_closed: false })).toEqual({});
    expect(draftChanges(SAVED, { group_by: null, layout: 'list', hierarchy: 'tree' })).toEqual({});
  });

  it('keeps each setting that differs and drops each one that does not', () => {
    const changes = draftChanges(SAVED, { layout: 'board', show_closed: false, group_by: 'status', hierarchy: 'tree' });
    expect(changes).toEqual({ layout: 'board', group_by: 'status' });
  });

  it('treats the order of the sort rules and of the fields as part of the setting', () => {
    expect(draftChanges(SAVED, { visible_fields: ['due_date', 'assignee'] })).toEqual({ visible_fields: ['due_date', 'assignee'] });
    expect(draftChanges(SAVED, { visible_fields: ['assignee', 'due_date'] })).toEqual({});
    expect(draftChanges(SAVED, { sort: [{ field: 'due_date', dir: 'desc' }] })).toEqual({ sort: [{ field: 'due_date', dir: 'desc' }] });
    expect(draftChanges(SAVED, { sort: [{ dir: 'asc', field: 'due_date' }] })).toEqual({});
  });

  it('compares against what is saved now, so a change that has since been saved is no longer a change', () => {
    const draft = { show_closed: true, filter: filter() };
    expect(Object.keys(draftChanges(SAVED, draft)).sort()).toEqual(['filter', 'show_closed']);
    // After Save, the view's saved settings are the draft's.
    expect(draftChanges({ ...SAVED, ...draft }, draft)).toEqual({});
    // Saved from somewhere else with only one of the two: the other is still a change here.
    expect(draftChanges({ ...SAVED, show_closed: true }, draft)).toEqual({ filter: filter() });
  });

  it('ignores a setting left undefined', () => {
    expect(draftChanges(SAVED, { group_by: undefined, layout: undefined })).toEqual({});
  });
});
