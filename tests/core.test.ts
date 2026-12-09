// Tests for the product rules in shared/: the tree, every op, filters and recurrence.
// No HTTP and no storage here; tests/api.test.ts covers those.
import { describe, expect, it } from 'vitest';
import type {
  FilterGroup, ID, ISODate, PropertyDef, Recurrence, StoredTask, Task, User, Workspace, WorkspaceData,
} from '../shared/types';
import { MAX_TASK_DEPTH, MAX_TEMPLATE_DEPTH, MAX_VIEW_DEPTH } from '../shared/types';
import { addDays, addMonths, isISODate, isTime, presetRange, resolveDateValue, startOfWeek, todayIn, weekday } from '../shared/dates';
import { isId, newId, randomString } from '../shared/ids';
import { computeTree, materialize, positionAmong, projectForViewer, respaceIfCrowded } from '../shared/tree';
import {
  andFilters, mergeFilters, compareTasks, evaluateView, matchesCondition, matchesFilter, resolveViewFilter, type FilterContext,
} from '../shared/filter';
import { describeRecurrence, nextOccurrence, validateRecurrence } from '../shared/recurrence';
import {
  OpError, canSeeView, clearSamples, createProperty, createTask, createTemplate, createView, deleteProperty,
  deleteTask, deleteTemplate, deleteView, duplicateTask, duplicateView, moveTask, newEffects, noteComment,
  notesExcerpt, projectTemplates, projectViews, purgeTask, resolveUser, restoreTask, trashRoots, updateProperty,
  updateTask, updateTemplate, updateView,
  type CreateTaskInput, type Effects, type OpContext, type UpdateTaskInput,
} from '../shared/ops';

// ---------------------------------------------------------------- a small world to test in

const TODAY: ISODate = '2026-03-04'; // a Wednesday

function person(name: string, kind: User['kind'] = 'human'): User {
  return {
    id: newId('u'),
    email: kind === 'human' ? `${name.toLowerCase()}@example.test` : null,
    name,
    avatar_url: null,
    kind,
    created_at: '2026-01-01T00:00:00.000Z',
  };
}

/** Ann owns the workspace. Ben and Cat are members. Claude is the agent. */
function world() {
  const ann = person('Ann');
  const ben = person('Ben');
  const cat = person('Cat');
  const claude = person('Claude', 'agent');
  const users = [ann, ben, cat, claude];
  const workspace: Workspace = {
    id: newId('ws'),
    name: 'Test workspace',
    allowed_domains: ['example.test'],
    timezone: 'America/Chicago',
    week_starts_on: 0,
    members: users.map((u) => ({ user_id: u.id, role: u === ann ? 'owner' as const : 'member' as const, joined_at: u.created_at })),
    created_at: '2026-01-01T00:00:00.000Z',
  };
  const data: WorkspaceData = { properties: [], templates: [], views: [], tasks: [] };
  const tree = { humanMemberIds: [ann.id, ben.id, cat.id] };

  // Each op gets a later "now", so two deletes never share a timestamp the way they could not in real use.
  let clock = Date.parse('2026-03-04T15:00:00.000Z');
  const ctx = (actor: User, today: ISODate = TODAY): OpContext => ({
    actor,
    role: workspace.members.find((m) => m.user_id === actor.id)!.role,
    workspace,
    users,
    now: new Date((clock += 1000)).toISOString(),
    today,
    newId,
  });

  const add = (actor: User, input: CreateTaskInput, fx: Effects = newEffects()) => createTask(data, ctx(actor), fx, input);
  const patch = (actor: User, id: ID, change: UpdateTaskInput, today: ISODate = TODAY, fx: Effects = newEffects()) =>
    updateTask(data, ctx(actor, today), fx, id, change);
  /** What one person sees, with computed fields: the same two steps the server takes. */
  const see = (viewer: User): Task[] => materialize(projectForViewer(data.tasks, viewer.id, tree), tree);
  const seen = (viewer: User, id: ID): Task | undefined => see(viewer).find((t) => t.id === id);
  const stored = (id: ID): StoredTask => data.tasks.find((t) => t.id === id)!;
  const prop = (actor: User, input: Parameters<typeof createProperty>[2]): PropertyDef => createProperty(data, ctx(actor), input);
  const fctx = (me: User, today: ISODate = TODAY, weekStartsOn: 0 | 1 = 0): FilterContext => ({
    me: me.id,
    today,
    weekStartsOn,
    timezone: workspace.timezone,
    properties: new Map(data.properties.map((p) => [p.id, p])),
    users: new Map(users.map((u) => [u.id, u])),
  });

  return { ann, ben, cat, claude, users, workspace, data, tree, ctx, add, patch, see, seen, stored, prop, fctx };
}

/** Runs `fn` and returns the OpError it throws. Fails when it does not throw one. */
function refused(fn: () => unknown): OpError {
  try {
    fn();
  } catch (e) {
    if (e instanceof OpError) return e;
    throw e;
  }
  throw new Error('Expected the op to be refused, but it went through.');
}

const ids = (tasks: { id: ID }[]) => tasks.map((t) => t.id);
const and = (...conditions: FilterGroup['conditions']): FilterGroup => ({ combinator: 'and', conditions });
const or = (...conditions: FilterGroup['conditions']): FilterGroup => ({ combinator: 'or', conditions });

// ---------------------------------------------------------------- ids and dates

describe('ids', () => {
  it('makes prefixed ids from an alphabet without look-alike characters', () => {
    const id = newId('t');
    expect(id).toMatch(/^t_[23456789abcdefghjkmnpqrstuvwxyz]{12}$/);
    expect(isId(id, 't')).toBe(true);
    expect(isId(id, 'v')).toBe(false);
    expect(isId('t_short')).toBe(false);
    expect(isId('t_has0zero0000')).toBe(false);
    expect(isId(42)).toBe(false);
  });

  it('makes random strings of the asked length that do not repeat', () => {
    const many = new Set(Array.from({ length: 200 }, () => randomString(40)));
    expect(many.size).toBe(200);
    for (const s of many) expect(s).toHaveLength(40);
  });
});

describe('dates', () => {
  it('accepts real calendar dates only', () => {
    expect(isISODate('2026-03-04')).toBe(true);
    expect(isISODate('2028-02-29')).toBe(true); // a leap day
    expect(isISODate('2026-3-4')).toBe(false);
    expect(isISODate('03/04/2026')).toBe(false);
    expect(isISODate('2026-03-04T10:00:00Z')).toBe(false);
    expect(isISODate(20260304)).toBe(false);
    expect(isISODate(null)).toBe(false);
  });

  it('refuses dates that are not on the calendar', () => {
    expect(isISODate('2026-02-31')).toBe(false);
    expect(isISODate('2026-02-29')).toBe(false); // 2026 is not a leap year
    expect(isISODate('2026-13-01')).toBe(false);
    expect(isISODate('2026-00-10')).toBe(false);
    expect(isISODate('2026-04-31')).toBe(false);
    expect(isISODate('2026-01-00')).toBe(false);
  });

  it('accepts 24-hour times only', () => {
    expect(isTime('00:00')).toBe(true);
    expect(isTime('23:59')).toBe(true);
    expect(isTime('24:00')).toBe(false);
    expect(isTime('9:30')).toBe(false);
    expect(isTime('09:60')).toBe(false);
  });

  it('adds days and months across month and year ends', () => {
    expect(addDays('2026-12-31', 1)).toBe('2027-01-01');
    expect(addDays('2026-03-01', -1)).toBe('2026-02-28');
    expect(addMonths('2026-01-31', 1)).toBe('2026-02-28'); // clamped to the month's last day
    expect(addMonths('2026-11-15', 3)).toBe('2027-02-15');
    expect(addMonths('2026-01-10', 1, 'last')).toBe('2026-02-28');
    expect(addMonths('2026-01-10', 1, 31)).toBe('2026-02-28');
    expect(weekday('2026-03-04')).toBe(3);
  });

  it('starts the week on the day the workspace chose', () => {
    expect(startOfWeek('2026-03-04', 0)).toBe('2026-03-01'); // Sunday
    expect(startOfWeek('2026-03-04', 1)).toBe('2026-03-02'); // Monday
    expect(startOfWeek('2026-03-01', 1)).toBe('2026-02-23'); // a Sunday belongs to the week that began on Monday
  });

  it('works out today in the workspace time zone, not in UTC', () => {
    const lateEveningInChicago = new Date('2026-03-05T04:30:00.000Z'); // 10:30 pm on the 4th in Chicago
    expect(todayIn('America/Chicago', lateEveningInChicago)).toBe('2026-03-04');
    expect(todayIn('UTC', lateEveningInChicago)).toBe('2026-03-05');
    expect(todayIn('Not/AZone', lateEveningInChicago)).toBe('2026-03-05'); // falls back to UTC
  });

  it('resolves date tokens', () => {
    expect(resolveDateValue('@today', TODAY)).toBe('2026-03-04');
    expect(resolveDateValue('@tomorrow', TODAY)).toBe('2026-03-05');
    expect(resolveDateValue('@yesterday', TODAY)).toBe('2026-03-03');
    expect(resolveDateValue({ offset_days: 10 }, TODAY)).toBe('2026-03-14');
    expect(resolveDateValue({ offset_days: -4 }, TODAY)).toBe('2026-02-28');
    expect(resolveDateValue('2026-07-01', TODAY)).toBe('2026-07-01');
    expect(resolveDateValue('next tuesday', TODAY)).toBeNull();
  });

  it('gives each preset its range', () => {
    expect(presetRange('overdue', TODAY)).toEqual({ from: null, to: '2026-03-03' });
    expect(presetRange('today', TODAY)).toEqual({ from: '2026-03-04', to: '2026-03-04' });
    expect(presetRange('this_week', TODAY, 0)).toEqual({ from: '2026-03-01', to: '2026-03-07' });
    expect(presetRange('this_week', TODAY, 1)).toEqual({ from: '2026-03-02', to: '2026-03-08' });
    expect(presetRange('next_week', TODAY, 0)).toEqual({ from: '2026-03-08', to: '2026-03-14' });
    expect(presetRange('last_week', TODAY, 0)).toEqual({ from: '2026-02-22', to: '2026-02-28' });
    expect(presetRange('next_7_days', TODAY)).toEqual({ from: '2026-03-04', to: '2026-03-11' });
    expect(presetRange('past_30_days', TODAY)).toEqual({ from: '2026-02-02', to: '2026-03-04' });
    expect(presetRange('this_month', TODAY)).toEqual({ from: '2026-03-01', to: '2026-03-31' });
    expect(presetRange('next_month', TODAY)).toEqual({ from: '2026-04-01', to: '2026-04-30' });
    expect(presetRange('next_month', '2026-12-15')).toEqual({ from: '2027-01-01', to: '2027-01-31' });
  });
});

// ---------------------------------------------------------------- the tree

describe('tree: depth, path and counts', () => {
  it('computes depth, the path from the top, and subtask counts', () => {
    const w = world();
    const top = w.add(w.ann, { title: 'Top', children: [{ title: 'Mid', children: [{ title: 'Leaf', status: 'complete' }, { title: 'Leaf 2' }] }] });
    const [mid] = w.data.tasks.filter((t) => t.parent_id === top.id);
    const leaves = w.data.tasks.filter((t) => t.parent_id === mid.id);
    const view = w.see(w.ann);
    const get = (id: ID) => view.find((t) => t.id === id)!;

    expect(get(top.id)).toMatchObject({ depth: 0, path: [], child_count: 1, open_child_count: 1 });
    expect(get(mid.id)).toMatchObject({ depth: 1, child_count: 2, open_child_count: 1 });
    expect(get(mid.id).path).toEqual([{ id: top.id, title: 'Top' }]);
    expect(get(leaves[0].id).depth).toBe(2);
    expect(get(leaves[0].id).path).toEqual([{ id: top.id, title: 'Top' }, { id: mid.id, title: 'Mid' }]);
  });

  it('keeps siblings in position order', () => {
    const w = world();
    const parent = w.add(w.ann, { title: 'Parent' });
    const b = w.add(w.ann, { title: 'B', parent_id: parent.id });
    const c = w.add(w.ann, { title: 'C', parent_id: parent.id });
    const a = w.add(w.ann, { title: 'A', parent_id: parent.id, first: true });
    const between = w.add(w.ann, { title: 'B and a half', parent_id: parent.id, after_id: b.id });
    const beforeC = w.add(w.ann, { title: 'Just before C', parent_id: parent.id, before_id: c.id });
    const order = w.data.tasks.filter((t) => t.parent_id === parent.id).sort((x, y) => x.position - y.position).map((t) => t.title);
    expect(order).toEqual(['A', 'B', 'B and a half', 'Just before C', 'C']);
    expect([a, between, beforeC].every((t) => Number.isFinite(t.position))).toBe(true);
  });

  it('places a task among its siblings and re-spaces positions that have run out of room', () => {
    const siblings = [{ id: 'a', position: 1024 }, { id: 'b', position: 2048 }];
    expect(positionAmong([])).toBe(1024);
    expect(positionAmong(siblings)).toBe(3072);
    expect(positionAmong(siblings, { first: true })).toBe(0);
    expect(positionAmong(siblings, { before_id: 'b' })).toBe(1536);
    expect(positionAmong(siblings, { after_id: 'a' })).toBe(1536);
    expect(positionAmong(siblings, { after_id: 'b' })).toBe(3072);
    expect(positionAmong(siblings, { before_id: 'nobody' })).toBe(3072);

    const crowded = [{ position: 1 }, { position: 1 + 1e-9 }, { position: 5 }];
    expect(respaceIfCrowded(crowded)).toBe(true);
    expect(crowded.map((s) => s.position)).toEqual([1024, 2048, 3072]);
    expect(respaceIfCrowded([{ position: 1 }, { position: 2 }])).toBe(false);
  });
});

describe('tree: inherited property values', () => {
  function setUp() {
    const w = world();
    const client = w.prop(w.ann, { name: 'Client', type: 'text' });
    const stage = w.prop(w.ann, { name: 'Stage', type: 'select', options: [{ label: 'Plan' }, { label: 'Build' }] });
    const [plan, build] = stage.options;
    const parent = w.add(w.ann, { title: 'Parent', props: { [client.id]: 'Acme', [stage.id]: plan.id } });
    const child = w.add(w.ann, { title: 'Child', parent_id: parent.id });
    const grandchild = w.add(w.ann, { title: 'Grandchild', parent_id: child.id });
    return { w, client, stage, plan, build, parent, child, grandchild };
  }

  it("shows a parent's value on the child, and says where it came from", () => {
    const { w, client, stage, plan, parent, child, grandchild } = setUp();
    expect(w.stored(child.id).props).toEqual({});
    expect(w.seen(w.ann, child.id)).toMatchObject({
      effective_props: { [client.id]: 'Acme', [stage.id]: plan.id },
      inherited_from: { [client.id]: parent.id, [stage.id]: parent.id },
    });
    // Two levels down, the source is still the task that actually holds the value.
    expect(w.seen(w.ann, grandchild.id)!.inherited_from).toEqual({ [client.id]: parent.id, [stage.id]: parent.id });
    expect(w.seen(w.ann, parent.id)!.inherited_from).toEqual({});
  });

  it("lets a child's own value win, for itself and for everything beneath it", () => {
    const { w, client, stage, plan, build, parent, child, grandchild } = setUp();
    w.patch(w.ann, child.id, { props: { [stage.id]: build.id } });
    expect(w.seen(w.ann, child.id)).toMatchObject({
      effective_props: { [client.id]: 'Acme', [stage.id]: build.id },
      inherited_from: { [client.id]: parent.id },
    });
    expect(w.seen(w.ann, grandchild.id)).toMatchObject({
      effective_props: { [stage.id]: build.id },
      inherited_from: { [client.id]: parent.id, [stage.id]: child.id },
    });
    expect(w.seen(w.ann, parent.id)!.effective_props[stage.id]).toBe(plan.id);
  });

  it('treats an own null as "empty here", which blocks the parent\'s value', () => {
    const { w, client, stage, plan, parent, child, grandchild } = setUp();
    w.patch(w.ann, child.id, { props: { [client.id]: null } });
    expect(w.stored(child.id).props).toEqual({ [client.id]: null });
    const seenChild = w.seen(w.ann, child.id)!;
    expect(seenChild.effective_props).toEqual({ [stage.id]: plan.id });
    expect(client.id in seenChild.effective_props).toBe(false);
    expect(seenChild.inherited_from).toEqual({ [stage.id]: parent.id });
    // The block holds for the grandchild too.
    expect(client.id in w.seen(w.ann, grandchild.id)!.effective_props).toBe(false);
  });

  it('restores the inherited value with props_unset', () => {
    const { w, client, stage, build, parent, child } = setUp();
    w.patch(w.ann, child.id, { props: { [client.id]: null, [stage.id]: build.id } });
    w.patch(w.ann, child.id, { props_unset: [client.id, 'stage'] }); // an id, and a name in any case
    expect(w.stored(child.id).props).toEqual({});
    expect(w.seen(w.ann, child.id)).toMatchObject({
      effective_props: { [client.id]: 'Acme' },
      inherited_from: { [client.id]: parent.id, [stage.id]: parent.id },
    });
  });

  it('re-resolves inherited values when a task moves', () => {
    const { w, client, stage, child, grandchild } = setUp();
    const other = w.add(w.ann, { title: 'Other parent', props: { [client.id]: 'Globex' } });
    moveTask(w.data, w.ctx(w.ann), newEffects(), child.id, { parent_id: other.id });
    expect(w.seen(w.ann, child.id)).toMatchObject({ effective_props: { [client.id]: 'Globex' }, inherited_from: { [client.id]: other.id } });
    expect(stage.id in w.seen(w.ann, child.id)!.effective_props).toBe(false);
    expect(w.seen(w.ann, grandchild.id)!.inherited_from).toEqual({ [client.id]: other.id });

    moveTask(w.data, w.ctx(w.ann), newEffects(), child.id, { parent_id: null });
    expect(w.seen(w.ann, child.id)).toMatchObject({ effective_props: {}, inherited_from: {}, depth: 0, path: [] });
  });

  it('accepts property names and option labels in place of ids', () => {
    const w = world();
    const stage = w.prop(w.ann, { name: 'Stage', type: 'select', options: [{ label: 'Plan' }, { label: 'Build' }] });
    const tags = w.prop(w.ann, { name: 'Tags', type: 'multi_select', options: [{ label: 'Red' }, { label: 'Blue' }, { label: 'Green' }] });
    const who = w.prop(w.ann, { name: 'Reviewer', type: 'person' });
    const size = w.prop(w.ann, { name: 'Size', type: 'number' });
    const done = w.prop(w.ann, { name: 'Signed off', type: 'checkbox' });
    const link = w.prop(w.ann, { name: 'Link', type: 'url' });
    const when = w.prop(w.ann, { name: 'Review on', type: 'date' });

    const task = w.add(w.ann, {
      title: 'By name',
      props: { stage: 'build', TAGS: ['Red', 'green', 'Red'], Reviewer: 'ben@example.test', Size: '1,250', 'signed off': 'yes', Link: 'example.test/doc', 'Review on': '2026-04-01' },
    });
    expect(task.props).toEqual({
      [stage.id]: stage.options[1].id,
      [tags.id]: [tags.options[0].id, tags.options[2].id],
      [who.id]: w.ben.id,
      [size.id]: 1250,
      [done.id]: true,
      [link.id]: 'https://example.test/doc',
      [when.id]: '2026-04-01',
    });

    w.patch(w.ann, task.id, { props: { Reviewer: 'Claude', Tags: 'Blue' } });
    expect(w.stored(task.id).props[who.id]).toBe(w.claude.id);
    expect(w.stored(task.id).props[tags.id]).toEqual([tags.options[1].id]);

    expect(refused(() => w.add(w.ann, { title: 'x', props: { Nope: 1 } })).message).toBe('There is no property "Nope".');
    expect(refused(() => w.add(w.ann, { title: 'x', props: { Stage: 'Ship' } })).message).toContain('"Ship" is not an option of "Stage"');
    expect(refused(() => w.add(w.ann, { title: 'x', props: { Size: 'big' } })).code).toBe('invalid');
    expect(refused(() => w.add(w.ann, { title: 'x', props: { Reviewer: 'nobody@example.test' } })).code).toBe('invalid');
    expect(refused(() => w.add(w.ann, { title: 'x', props: { 'Review on': '04/01/2026' } })).code).toBe('invalid');
  });

  it('clears a value given as an empty string, whatever the property type', () => {
    const w = world();
    const stage = w.prop(w.ann, { name: 'Stage', type: 'select', options: [{ label: 'Plan' }] });
    const size = w.prop(w.ann, { name: 'Size', type: 'number' });
    const link = w.prop(w.ann, { name: 'Link', type: 'url' });
    const when = w.prop(w.ann, { name: 'Review on', type: 'date' });
    const task = w.add(w.ann, { title: 'Cleared', props: { Stage: '', Size: '', Link: '', 'Review on': '' } });
    expect(task.props).toEqual({ [stage.id]: null, [size.id]: null, [link.id]: null, [when.id]: null });
    // A real zero is still a number.
    expect(w.add(w.ann, { title: 'Zero', props: { Size: 0 } }).props[size.id]).toBe(0);
    expect(w.add(w.ann, { title: 'Zero as text', props: { Size: '0' } }).props[size.id]).toBe(0);
  });
});

describe('tree: who can see a task', () => {
  it('keeps a task private to its creator by default', () => {
    const w = world();
    const task = w.add(w.ann, { title: 'Mine' });
    expect(w.seen(w.ann, task.id)).toMatchObject({ audience: [w.ann.id], effective_sharing: { mode: 'private' }, sharing_from: null });
    for (const other of [w.ben, w.cat, w.claude]) expect(w.seen(other, task.id)).toBeUndefined();
  });

  it('always includes the creator and the assignee', () => {
    const w = world();
    const task = w.add(w.ann, { title: 'For Ben', assignee_id: w.ben.id });
    expect(w.seen(w.ben, task.id)).toBeDefined();
    expect(w.seen(w.cat, task.id)).toBeUndefined();
    // The task is still private as far as sharing goes; Ben sees it because it is his to do.
    expect(w.seen(w.ben, task.id)!.effective_sharing).toEqual({ mode: 'private' });
    w.patch(w.ann, task.id, { assignee_id: w.cat.id });
    expect(w.seen(w.ben, task.id)).toBeUndefined();
    expect(w.seen(w.cat, task.id)).toBeDefined();
    expect(w.seen(w.ann, task.id)).toBeDefined();
  });

  it('shares with named people only', () => {
    const w = world();
    const task = w.add(w.ann, { title: 'For Ben to see', sharing: { mode: 'users', user_ids: [w.ben.id] } });
    expect(w.seen(w.ben, task.id)).toBeDefined();
    expect(w.seen(w.cat, task.id)).toBeUndefined();
    expect(w.seen(w.claude, task.id)).toBeUndefined();
  });

  it('shares with the workspace: every person, and not the agent', () => {
    const w = world();
    const task = w.add(w.ann, { title: 'For everyone', sharing: { mode: 'workspace' } });
    expect(w.seen(w.ben, task.id)).toBeDefined();
    expect(w.seen(w.cat, task.id)).toBeDefined();
    expect(w.seen(w.claude, task.id)).toBeUndefined();
    expect(w.seen(w.ann, task.id)!.audience.sort()).toEqual([w.ann.id, w.ben.id, w.cat.id].sort());
  });

  it('reaches the agent only when it is named, assigned, or the creator', () => {
    const w = world();
    const named = w.add(w.ann, { title: 'Named', sharing: { mode: 'users', user_ids: ['Claude'] } });
    const assigned = w.add(w.ann, { title: 'Assigned', assignee_id: 'claude', sharing: { mode: 'workspace' } });
    const own = w.add(w.claude, { title: "Claude's own" });
    expect(ids(w.see(w.claude)).sort()).toEqual([named.id, assigned.id, own.id].sort());
    expect(w.seen(w.ann, own.id)).toBeUndefined();
  });

  it('lets a subtask follow its parent, and says which ancestor decided', () => {
    const w = world();
    const parent = w.add(w.ann, { title: 'Shared parent', sharing: { mode: 'users', user_ids: [w.ben.id] } });
    const child = w.add(w.ann, { title: 'Child', parent_id: parent.id });
    const grandchild = w.add(w.ann, { title: 'Grandchild', parent_id: child.id });
    for (const t of [child, grandchild]) {
      expect(w.stored(t.id).sharing).toBeNull();
      expect(w.seen(w.ben, t.id)).toMatchObject({ effective_sharing: { mode: 'users', user_ids: [w.ben.id] }, sharing_from: parent.id });
      expect(w.seen(w.cat, t.id)).toBeUndefined();
    }
  });

  it("gives a subtask its parent's whole audience, the assignee included", () => {
    const w = world();
    const parent = w.add(w.ann, { title: 'Assigned to Ben', assignee_id: w.ben.id });
    const child = w.add(w.ann, { title: 'Child', parent_id: parent.id });
    expect(w.seen(w.ben, child.id)).toBeDefined();
    expect(w.seen(w.cat, child.id)).toBeUndefined();
  });

  it('keeps a private subtask hidden under a shared parent, with everything beneath it', () => {
    const w = world();
    const parent = w.add(w.ann, { title: 'Shared parent', sharing: { mode: 'workspace' } });
    const secret = w.add(w.ann, { title: 'Private child', parent_id: parent.id, sharing: { mode: 'private' } });
    const below = w.add(w.ann, { title: 'Under the private child', parent_id: secret.id });
    expect(w.seen(w.ben, parent.id)).toBeDefined();
    expect(w.seen(w.ben, secret.id)).toBeUndefined();
    expect(w.seen(w.ben, below.id)).toBeUndefined();
    // Ben's copy of the parent counts only what Ben can see.
    expect(w.seen(w.ben, parent.id)).toMatchObject({ child_count: 0, open_child_count: 0 });
    expect(w.seen(w.ann, parent.id)).toMatchObject({ child_count: 1 });
  });

  it('lets a subtask be shared more widely than its parent', () => {
    const w = world();
    const parent = w.add(w.ann, { title: 'Private parent' });
    const open = w.add(w.ann, { title: 'Open child', parent_id: parent.id, sharing: { mode: 'workspace' } });
    expect(w.seen(w.ben, parent.id)).toBeUndefined();
    expect(w.seen(w.ben, open.id)).toBeDefined();
  });

  it('treats sharing with nobody as private', () => {
    const w = world();
    const task = w.add(w.ann, { title: 'Nobody', sharing: { mode: 'users', user_ids: [] } });
    expect(task.sharing).toEqual({ mode: 'private' });
    expect(refused(() => w.add(w.ann, { title: 'x', sharing: { mode: 'everyone' } as never })).code).toBe('invalid');
    expect(refused(() => w.add(w.ann, { title: 'x', sharing: { mode: 'users', user_ids: ['stranger@example.test'] } })).code).toBe('invalid');
  });
});

describe('tree: a visible task under a parent the viewer cannot see', () => {
  function setUp() {
    const w = world();
    const client = w.prop(w.ann, { name: 'Client', type: 'text' });
    const stage = w.prop(w.ann, { name: 'Stage', type: 'text' });
    const top = w.add(w.ann, { title: 'SECRET TOP', props: { Client: 'Acme' } });
    const parent = w.add(w.ann, { title: 'SECRET PARENT', parent_id: top.id, props: { Stage: 'hidden stage' } });
    const child = w.add(w.ann, { title: 'For Ben', parent_id: parent.id, assignee_id: w.ben.id, props: { Stage: 'own stage' } });
    const grandchild = w.add(w.ann, { title: 'Under For Ben', parent_id: child.id });
    return { w, client, stage, top, parent, child, grandchild };
  }

  it('shows the task with its real depth, and its ancestors without their titles', () => {
    const { w, top, parent, child, grandchild } = setUp();
    expect(ids(w.see(w.ben)).sort()).toEqual([child.id, grandchild.id].sort());
    const seenChild = w.seen(w.ben, child.id)!;
    expect(seenChild.depth).toBe(2);
    expect(seenChild.parent_id).toBe(parent.id);
    expect(seenChild.path).toEqual([{ id: top.id, title: null }, { id: parent.id, title: null }]);
    expect(w.seen(w.ben, grandchild.id)!.path).toEqual([{ id: top.id, title: null }, { id: parent.id, title: null }, { id: child.id, title: 'For Ben' }]);
    expect(w.seen(w.ben, grandchild.id)!.depth).toBe(3);
  });

  it('never puts a hidden ancestor\'s title anywhere in what the viewer receives', () => {
    const { w } = setUp();
    const everything = JSON.stringify(w.see(w.ben));
    expect(everything).not.toContain('SECRET');
    // The creator still sees the titles.
    expect(JSON.stringify(w.see(w.ann))).toContain('SECRET PARENT');
  });

  it('still resolves inherited values, and keeps a hidden value the task overrides to itself', () => {
    const { w, client, stage, top, child } = setUp();
    const seenChild = w.seen(w.ben, child.id)!;
    expect(seenChild.effective_props).toEqual({ [client.id]: 'Acme', [stage.id]: 'own stage' });
    expect(seenChild.inherited_from).toEqual({ [client.id]: top.id });
    // The parent's own "hidden stage" is replaced by the child's value, so it is not sent at all.
    expect(seenChild.ctx!.base_props).toEqual({ [client.id]: 'Acme' });
    expect(JSON.stringify(seenChild)).not.toContain('hidden stage');
  });

  it("matches what the creator sees for the task's own computed fields", () => {
    const { w, child } = setUp();
    const mine = w.seen(w.ann, child.id)!;
    const theirs = w.seen(w.ben, child.id)!;
    for (const key of ['depth', 'effective_props', 'inherited_from', 'effective_sharing', 'sharing_from'] as const) {
      expect(theirs[key]).toEqual(mine[key]);
    }
    expect([...theirs.audience].sort()).toEqual([...mine.audience].sort());
  });

  it('treats a task whose parent no longer exists as top level', () => {
    const w = world();
    const task = w.add(w.ann, { title: 'Orphan' });
    w.stored(task.id).parent_id = 't_gonegonegone';
    expect(w.seen(w.ann, task.id)).toMatchObject({ parent_id: null, depth: 0, path: [] });
  });

  it('leaves trashed tasks out of every view', () => {
    const w = world();
    const task = w.add(w.ann, { title: 'Soon gone', sharing: { mode: 'workspace' } });
    deleteTask(w.data, w.ctx(w.ann), newEffects(), task.id);
    for (const viewer of [w.ann, w.ben]) expect(w.seen(viewer, task.id)).toBeUndefined();
  });

  it('computes the same tree for the whole workspace as the ops use', () => {
    const { w, child, parent } = setUp();
    const computed = computeTree(w.data.tasks, w.tree);
    expect(computed.get(child.id)!.audience.sort()).toEqual([w.ann.id, w.ben.id].sort());
    expect(computed.get(parent.id)!.audience).toEqual([w.ann.id]);
  });
});

// ---------------------------------------------------------------- ops: tasks

describe('ops: creating tasks', () => {
  it('fills in a new task', () => {
    const w = world();
    const fx = newEffects();
    const task = w.add(w.ann, { title: '  Write   the brief  ', due_date: '2026-03-10', due_time: '09:30', notes: '# Brief\n\nSome **bold** text.' }, fx);
    expect(task).toMatchObject({
      title: 'Write the brief',
      status: 'not_started',
      owner_id: w.ann.id,
      assignee_id: null,
      parent_id: null,
      sharing: null,
      due_date: '2026-03-10',
      due_time: '09:30',
      notes_excerpt: 'Brief Some bold text.',
      notes_length: 28,
      occurrence: 1,
      series_id: null,
      completed_at: null,
      deleted_at: null,
      sample: false,
    });
    expect(fx.touched.has(task.id)).toBe(true);
    expect(fx.events).toEqual([{ task_id: task.id, type: 'created', data: {} }]);
    expect(fx.notesWrites).toEqual([{ task_id: task.id, text: '# Brief\n\nSome **bold** text.' }]);
  });

  it('refuses bad input with a plain message', () => {
    const w = world();
    expect(refused(() => w.add(w.ann, {})).message).toBe('A task needs a title.');
    expect(refused(() => w.add(w.ann, { title: '   ' })).message).toBe('A task needs a title.');
    expect(refused(() => w.add(w.ann, { title: 'x'.repeat(501) })).code).toBe('invalid');
    expect(refused(() => w.add(w.ann, { title: 'x', status: 'done' as never })).message).toContain('status must be one of');
    expect(refused(() => w.add(w.ann, { title: 'x', due_date: 'tomorrow' })).message).toBe('due_date must be a date in the form YYYY-MM-DD.');
    expect(refused(() => w.add(w.ann, { title: 'x', due_date: '2026-02-31' })).message).toBe('due_date must be a date in the form YYYY-MM-DD.');
    expect(refused(() => w.add(w.ann, { title: 'x', due_date: '2026-03-10', due_time: '9am' })).message).toContain('due_time');
    expect(refused(() => w.add(w.ann, { title: 'x', assignee_id: 'stranger@example.test' })).message).toBe('"stranger@example.test" is not a member of this workspace.');
    expect(refused(() => w.add(w.ann, { title: 'x', parent_id: 't_nosuchtask22' })).code).toBe('not_found');
    expect(refused(() => w.add(w.ann, { title: 'x', template_id: 'tpl_nosuchone22' })).code).toBe('not_found');
    expect(w.data.tasks).toHaveLength(0);
  });

  it('names an assignee by id, "@me", email or name', () => {
    const w = world();
    expect(w.add(w.ann, { title: 'a', assignee_id: w.ben.id }).assignee_id).toBe(w.ben.id);
    expect(w.add(w.ann, { title: 'b', assignee_id: '@me' }).assignee_id).toBe(w.ann.id);
    expect(w.add(w.ann, { title: 'c', assignee_id: 'BEN@example.test' }).assignee_id).toBe(w.ben.id);
    expect(w.add(w.ann, { title: 'd', assignee_id: 'claude' }).assignee_id).toBe(w.claude.id);
    expect(w.add(w.ann, { title: 'e', assignee_id: null }).assignee_id).toBeNull();
    expect(resolveUser(w.ctx(w.ann), '@none')).toBeNull();
  });

  it('keeps a client-chosen id when it is well formed and free', () => {
    const w = world();
    const chosen = newId('t');
    expect(w.add(w.ann, { title: 'Chosen', id: chosen }).id).toBe(chosen);
    expect(w.add(w.ann, { title: 'Taken', id: chosen }).id).not.toBe(chosen);
    expect(w.add(w.ann, { title: 'Malformed', id: '../../etc/passwd' }).id).toMatch(/^t_/);
    expect(w.add(w.ann, { title: 'Wrong prefix', id: newId('v') }).id).toMatch(/^t_/);
  });

  it('drops a time when there is no date, and marks a task created closed as completed', () => {
    const w = world();
    expect(w.add(w.ann, { title: 'No date', due_time: '10:00' }).due_time).toBeNull();
    const done = w.add(w.ann, { title: 'Already done', status: 'complete' });
    expect(done.completed_at).not.toBeNull();
  });

  it('creates nested children in one call, in the order given', () => {
    const w = world();
    const fx = newEffects();
    const top = w.add(w.ann, { title: 'Top', children: [{ title: 'One', children: [{ title: 'One A' }] }, { title: 'Two' }] }, fx);
    const children = w.data.tasks.filter((t) => t.parent_id === top.id).sort((a, b) => a.position - b.position);
    expect(children.map((t) => t.title)).toEqual(['One', 'Two']);
    expect(w.data.tasks.find((t) => t.title === 'One A')!.parent_id).toBe(children[0].id);
    expect(fx.touched.size).toBe(4);
    expect(fx.events.filter((e) => e.type === 'created')).toHaveLength(4);
  });

  it('will not create under a task the actor cannot see', () => {
    const w = world();
    const hidden = w.add(w.ann, { title: 'Private' });
    const err = refused(() => w.add(w.ben, { title: 'Sneak', parent_id: hidden.id }));
    expect(err.code).toBe('not_found');
    expect(err.message).toBe(`There is no task ${hidden.id}.`);
    expect(w.data.tasks).toHaveLength(1);
  });
});

describe('ops: nesting limits', () => {
  /** A chain of tasks, one under the other, `levels` deep below the top. Returns them top first. */
  function chain(w: ReturnType<typeof world>, levels: number, actor = w.ann): StoredTask[] {
    const out = [w.add(actor, { title: 'Level 0' })];
    for (let depth = 1; depth <= levels; depth++) out.push(w.add(actor, { title: `Level ${depth}`, parent_id: out[depth - 1].id }));
    return out;
  }

  it(`allows a task ${MAX_TASK_DEPTH} levels down and refuses one more`, () => {
    const w = world();
    const tasks = chain(w, MAX_TASK_DEPTH);
    expect(w.seen(w.ann, tasks[MAX_TASK_DEPTH].id)!.depth).toBe(5);
    const err = refused(() => w.add(w.ann, { title: 'Level 6', parent_id: tasks[MAX_TASK_DEPTH].id }));
    expect(err).toMatchObject({ code: 'invalid', status: 422, message: 'Tasks nest at most 5 levels deep.' });
    expect(w.data.tasks).toHaveLength(6);
  });

  it('applies the limit to children created in the same call, and creates nothing when it is broken', () => {
    const w = world();
    const nest = (levels: number): CreateTaskInput => ({ title: `n${levels}`, children: levels > 0 ? [nest(levels - 1)] : [] });
    expect(() => w.add(w.ann, nest(5))).not.toThrow();
    expect(w.data.tasks).toHaveLength(6);

    const before = JSON.stringify(w.data);
    const scratch: WorkspaceData = JSON.parse(before);
    expect(refused(() => createTask(scratch, w.ctx(w.ann), newEffects(), nest(6))).message).toBe('Tasks nest at most 5 levels deep.');

    const tasks = chain(w, 3);
    const scratch2: WorkspaceData = JSON.parse(JSON.stringify(w.data));
    // Depth 3 parent, then a child with two more levels under it would reach depth 6.
    expect(refused(() => createTask(scratch2, w.ctx(w.ann), newEffects(), { title: 'd4', parent_id: tasks[3].id, children: [{ title: 'd5', children: [{ title: 'd6' }] }] })).code).toBe('invalid');
  });

  it('applies the limit when a task moves, counting everything beneath it', () => {
    const w = world();
    const deep = chain(w, 4); // depths 0 to 4
    const leaf = w.add(w.ann, { title: 'Leaf' });
    const pair = w.add(w.ann, { title: 'Pair', children: [{ title: 'Pair child' }] });

    // A single task fits at depth 5.
    moveTask(w.data, w.ctx(w.ann), newEffects(), leaf.id, { parent_id: deep[4].id });
    expect(w.seen(w.ann, leaf.id)!.depth).toBe(5);

    // A task with a child would put that child at depth 6.
    const err = refused(() => moveTask(w.data, w.ctx(w.ann), newEffects(), pair.id, { parent_id: deep[4].id }));
    expect(err).toMatchObject({ code: 'invalid', message: 'That would nest tasks more than 5 levels deep.' });
    expect(w.stored(pair.id).parent_id).toBeNull();

    // One level higher it fits: the task at depth 4, its child at depth 5.
    moveTask(w.data, w.ctx(w.ann), newEffects(), pair.id, { parent_id: deep[3].id });
    expect(w.seen(w.ann, pair.id)!.depth).toBe(4);
  });

  it('counts depth through ancestors the actor cannot see', () => {
    const w = world();
    const deep = chain(w, 4);
    // Ben sees only the deepest task, which looks like the top of his list.
    w.patch(w.ann, deep[4].id, { assignee_id: w.ben.id });
    const first = w.add(w.ben, { title: 'Ben adds one', parent_id: deep[4].id });
    expect(w.seen(w.ben, first.id)!.depth).toBe(5);
    expect(refused(() => w.add(w.ben, { title: 'One too many', parent_id: first.id })).message).toBe('Tasks nest at most 5 levels deep.');
  });

  it('refuses cycles', () => {
    const w = world();
    const [top, mid, low] = chain(w, 2);
    expect(refused(() => moveTask(w.data, w.ctx(w.ann), newEffects(), top.id, { parent_id: top.id })).message).toBe('A task cannot be its own parent.');
    expect(refused(() => moveTask(w.data, w.ctx(w.ann), newEffects(), top.id, { parent_id: mid.id })).message).toBe('A task cannot move inside one of its own subtasks.');
    expect(refused(() => moveTask(w.data, w.ctx(w.ann), newEffects(), top.id, { parent_id: low.id })).message).toBe('A task cannot move inside one of its own subtasks.');
    expect(w.stored(top.id).parent_id).toBeNull();
    expect(w.stored(mid.id).parent_id).toBe(top.id);
  });
});

describe('ops: updating tasks', () => {
  it('changes the plain fields and records what changed', () => {
    const w = world();
    const task = w.add(w.ann, { title: 'Before', due_date: '2026-03-10', due_time: '10:00' });
    const fx = newEffects();
    w.patch(w.ann, task.id, { title: 'After', due_date: '2026-03-12', due_time: '11:15', assignee_id: w.ben.id }, TODAY, fx);
    expect(w.stored(task.id)).toMatchObject({ title: 'After', due_date: '2026-03-12', due_time: '11:15', assignee_id: w.ben.id });
    expect(fx.events.map((e) => e.type)).toEqual(['renamed', 'due', 'assigned']);
    expect(fx.events[0].data).toEqual({ from: 'Before', to: 'After' });
    expect(w.stored(task.id).updated_at > task.created_at).toBe(true);
  });

  it('does nothing, and records nothing, when the values are the same', () => {
    const w = world();
    const task = w.add(w.ann, { title: 'Same', due_date: '2026-03-10' });
    const before = JSON.stringify(w.stored(task.id));
    const fx = newEffects();
    w.patch(w.ann, task.id, { title: 'Same', due_date: '2026-03-10', status: 'not_started', assignee_id: null }, TODAY, fx);
    expect(JSON.stringify(w.stored(task.id))).toBe(before);
    expect(fx.events).toEqual([]);
    expect(fx.touched.size).toBe(0);
  });

  it('clears the time when the date is cleared', () => {
    const w = world();
    const task = w.add(w.ann, { title: 'Timed', due_date: '2026-03-10', due_time: '10:00' });
    w.patch(w.ann, task.id, { due_date: null });
    expect(w.stored(task.id)).toMatchObject({ due_date: null, due_time: null });
  });

  it('sets and clears completed_at as the task closes and reopens', () => {
    const w = world();
    const task = w.add(w.ann, { title: 'Close me' });
    w.patch(w.ann, task.id, { status: 'complete' });
    expect(w.stored(task.id).completed_at).not.toBeNull();
    w.patch(w.ann, task.id, { status: 'in_progress' });
    expect(w.stored(task.id).completed_at).toBeNull();
    w.patch(w.ann, task.id, { status: 'skipped' });
    expect(w.stored(task.id).completed_at).not.toBeNull();
  });

  it('writes notes and keeps a plain-text excerpt', () => {
    const w = world();
    const task = w.add(w.ann, { title: 'Notes' });
    const fx = newEffects();
    const notes = '## Plan\n\n- [Read this](https://example.test/a)\n- `code` and ~~struck~~\n\n```js\nsecret()\n```\n![alt](https://example.test/i.png) tail';
    w.patch(w.ann, task.id, { notes }, TODAY, fx);
    expect(fx.notesWrites).toEqual([{ task_id: task.id, text: notes }]);
    expect(w.stored(task.id).notes_excerpt).toBe('Plan Read this code and struck tail');
    expect(w.stored(task.id).notes_length).toBe(notes.length);
    expect(notesExcerpt('x'.repeat(1000))).toHaveLength(400);
    expect(refused(() => w.patch(w.ann, task.id, { notes: 'x'.repeat(400_001) })).message).toBe('Those notes are too long.');
  });

  it('lets only the creator, or the workspace owner, change who a task is shared with', () => {
    const w = world();
    const bens = w.add(w.ben, { title: "Ben's", sharing: { mode: 'workspace' } });
    const err = refused(() => w.patch(w.cat, bens.id, { sharing: { mode: 'private' } }));
    expect(err).toMatchObject({ code: 'forbidden', status: 403 });
    expect(w.stored(bens.id).sharing).toEqual({ mode: 'workspace' });
    // Cat may still change everything else on a task she can see.
    w.patch(w.cat, bens.id, { title: 'Renamed by Cat' });
    expect(w.stored(bens.id).title).toBe('Renamed by Cat');
    // Ann owns the workspace and can see the task, so she may.
    w.patch(w.ann, bens.id, { sharing: { mode: 'users', user_ids: [w.ann.id] } });
    expect(w.seen(w.cat, bens.id)).toBeUndefined();
    // Sending the same sharing back is not a change, even from someone who could not make one.
    expect(() => w.patch(w.ben, bens.id, { sharing: { mode: 'users', user_ids: [w.ann.id] } })).not.toThrow();
  });

  it('does not let the workspace owner touch a task she cannot see', () => {
    const w = world();
    const bens = w.add(w.ben, { title: "Ben's private task" });
    for (const attempt of [
      () => w.patch(w.ann, bens.id, { title: 'Mine now' }),
      () => w.patch(w.ann, bens.id, { sharing: { mode: 'workspace' } }),
      () => deleteTask(w.data, w.ctx(w.ann), newEffects(), bens.id),
      () => moveTask(w.data, w.ctx(w.ann), newEffects(), bens.id, { parent_id: null }),
      () => duplicateTask(w.data, w.ctx(w.ann), newEffects(), bens.id),
      () => noteComment(w.data, w.ctx(w.ann), newEffects(), bens.id),
    ]) {
      expect(refused(attempt)).toMatchObject({ code: 'not_found', message: `There is no task ${bens.id}.` });
    }
    expect(w.stored(bens.id)).toMatchObject({ title: "Ben's private task", sharing: null, deleted_at: null });
  });

  it('touches the subtasks when a change flows down to them', () => {
    const w = world();
    const client = w.prop(w.ann, { name: 'Client', type: 'text' });
    const parent = w.add(w.ann, { title: 'Parent', children: [{ title: 'Child' }] });
    const child = w.data.tasks.find((t) => t.parent_id === parent.id)!;
    const fx = newEffects();
    w.patch(w.ann, parent.id, { props: { [client.id]: 'Acme' }, sharing: { mode: 'workspace' } }, TODAY, fx);
    expect(fx.touched.has(child.id)).toBe(true);
    expect(fx.events.map((e) => e.type).sort()).toEqual(['props', 'shared']);
  });

  it('counts comments', () => {
    const w = world();
    const task = w.add(w.ann, { title: 'Talk', sharing: { mode: 'workspace' } });
    noteComment(w.data, w.ctx(w.ben), newEffects(), task.id);
    noteComment(w.data, w.ctx(w.ann), newEffects(), task.id);
    expect(w.stored(task.id).comment_count).toBe(2);
  });
});

describe('ops: moving tasks', () => {
  it('moves a task under a new parent and records it', () => {
    const w = world();
    const a = w.add(w.ann, { title: 'A' });
    const b = w.add(w.ann, { title: 'B' });
    const fx = newEffects();
    moveTask(w.data, w.ctx(w.ann), fx, b.id, { parent_id: a.id });
    expect(w.stored(b.id).parent_id).toBe(a.id);
    expect(fx.events).toEqual([{ task_id: b.id, type: 'moved', data: { from: null, to: a.id } }]);
  });

  it('reorders within the same parent without recording a move', () => {
    const w = world();
    const parent = w.add(w.ann, { title: 'P', children: [{ title: 'One' }, { title: 'Two' }, { title: 'Three' }] });
    const [one, two, three] = w.data.tasks.filter((t) => t.parent_id === parent.id).sort((a, b) => a.position - b.position);
    const fx = newEffects();
    moveTask(w.data, w.ctx(w.ann), fx, three.id, { before_id: one.id });
    moveTask(w.data, w.ctx(w.ann), fx, one.id, { after_id: two.id });
    const order = w.data.tasks.filter((t) => t.parent_id === parent.id).sort((a, b) => a.position - b.position).map((t) => t.title);
    expect(order).toEqual(['Three', 'Two', 'One']);
    expect(fx.events).toEqual([]);
  });

  it('will not move a task under one the actor cannot see', () => {
    const w = world();
    const hidden = w.add(w.ann, { title: 'Private' });
    const bens = w.add(w.ben, { title: "Ben's" });
    expect(refused(() => moveTask(w.data, w.ctx(w.ben), newEffects(), bens.id, { parent_id: hidden.id })).code).toBe('not_found');
    expect(w.stored(bens.id).parent_id).toBeNull();
  });

  it('lets only the creator, or the workspace owner, move a task under a different parent', () => {
    const w = world();
    const shared = { mode: 'workspace' as const };
    const project = w.add(w.ben, { title: "Ben's project", sharing: shared });
    const other = w.add(w.cat, { title: "Cat's project", sharing: shared });
    const one = w.add(w.ben, { title: 'One', parent_id: project.id });
    const two = w.add(w.ben, { title: 'Two', parent_id: project.id });

    // Moving a task changes who inherits access to it. Cat can see Ben's task, but it is not hers to move.
    for (const target of [other.id, null]) {
      const err = refused(() => moveTask(w.data, w.ctx(w.cat), newEffects(), one.id, { parent_id: target }));
      expect(err).toMatchObject({ code: 'forbidden', status: 403, message: 'Only the person who created a task can move it under a different task.' });
    }
    expect(w.stored(one.id).parent_id).toBe(project.id);

    // Reordering among its siblings is open to anyone who can see it.
    moveTask(w.data, w.ctx(w.cat), newEffects(), one.id, { after_id: two.id });
    expect(w.stored(one.id).position).toBeGreaterThan(w.stored(two.id).position);
    moveTask(w.data, w.ctx(w.cat), newEffects(), one.id, { parent_id: project.id, first: true });
    expect(w.stored(one.id).position).toBeLessThan(w.stored(two.id).position);

    // Its creator may move it anywhere they can see, and so may the workspace owner.
    moveTask(w.data, w.ctx(w.ben), newEffects(), one.id, { parent_id: other.id });
    expect(w.stored(one.id).parent_id).toBe(other.id);
    moveTask(w.data, w.ctx(w.ann), newEffects(), one.id, { parent_id: null });
    expect(w.stored(one.id).parent_id).toBeNull();
  });

  it('does not let an assignee widen who can see a private task by moving it', () => {
    const w = world();
    const secret = w.add(w.ann, { title: 'Private, assigned to Ben', assignee_id: w.ben.id });
    const open = w.add(w.ben, { title: "Ben's open project", sharing: { mode: 'workspace' } });
    expect(refused(() => moveTask(w.data, w.ctx(w.ben), newEffects(), secret.id, { parent_id: open.id })).code).toBe('forbidden');
    expect(w.seen(w.cat, secret.id)).toBeUndefined();
    expect(w.stored(secret.id).parent_id).toBeNull();
  });

  it('lets a person reorder their tasks under a parent they cannot see', () => {
    const w = world();
    const hidden = w.add(w.ann, { title: 'Private parent' });
    const one = w.add(w.ann, { title: 'One', parent_id: hidden.id, sharing: { mode: 'users', user_ids: [w.ben.id] } });
    const two = w.add(w.ann, { title: 'Two', parent_id: hidden.id, sharing: { mode: 'users', user_ids: [w.ben.id] } });
    expect(ids(w.see(w.ben)).sort()).toEqual([one.id, two.id].sort());

    moveTask(w.data, w.ctx(w.ben), newEffects(), one.id, { after_id: two.id });
    expect(w.stored(one.id).parent_id).toBe(hidden.id);
    expect(w.stored(one.id).position).toBeGreaterThan(w.stored(two.id).position);

    // Naming the parent it already has is the same request.
    moveTask(w.data, w.ctx(w.ben), newEffects(), one.id, { parent_id: hidden.id, before_id: two.id });
    expect(w.stored(one.id).position).toBeLessThan(w.stored(two.id).position);
    expect(w.stored(one.id).parent_id).toBe(hidden.id);
  });
});

describe('ops: duplicating tasks', () => {
  it('copies a task and its subtasks as the actor\'s own, reopened, right after the original', () => {
    const w = world();
    const original = w.add(w.ann, {
      title: 'Launch',
      sharing: { mode: 'workspace' },
      notes: 'Launch notes',
      status: 'complete',
      children: [{ title: 'Step', status: 'complete', notes: 'Step notes' }],
    });
    const after = w.add(w.ann, { title: 'After' });
    noteComment(w.data, w.ctx(w.ann), newEffects(), original.id);
    const fx = newEffects();
    const copy = duplicateTask(w.data, w.ctx(w.ben), fx, original.id);
    const step = w.data.tasks.find((t) => t.parent_id === copy.id)!;

    expect(copy).toMatchObject({ title: 'Launch (copy)', owner_id: w.ben.id, status: 'not_started', completed_at: null, comment_count: 0, sharing: { mode: 'workspace' } });
    expect(step).toMatchObject({ title: 'Step', owner_id: w.ben.id, status: 'not_started' });
    expect(copy.position).toBeGreaterThan(original.position);
    expect(copy.position).toBeLessThan(after.position);
    expect(fx.notesCopies).toEqual([{ from: original.id, to: copy.id }, { from: w.data.tasks.find((t) => t.parent_id === original.id)!.id, to: step.id }]);
    expect(fx.events).toEqual([{ task_id: copy.id, type: 'duplicated', data: { from: original.id } }]);
    // The original is untouched.
    expect(w.stored(original.id)).toMatchObject({ title: 'Launch', status: 'complete', owner_id: w.ann.id, comment_count: 1 });
  });

  it('honours the options', () => {
    const w = world();
    const original = w.add(w.ann, { title: 'Done thing', status: 'complete', children: [{ title: 'Sub' }] });
    const alone = duplicateTask(w.data, w.ctx(w.ann), newEffects(), original.id, { include_subtasks: false, reset_status: false, title: 'Named copy' });
    expect(alone).toMatchObject({ title: 'Named copy', status: 'complete' });
    expect(w.data.tasks.filter((t) => t.parent_id === alone.id)).toHaveLength(0);
  });

  it('copies only what the actor can see', () => {
    const w = world();
    const parent = w.add(w.ann, { title: 'Shared', sharing: { mode: 'workspace' } });
    w.add(w.ann, { title: 'Open child', parent_id: parent.id });
    w.add(w.ann, { title: 'SECRET child', parent_id: parent.id, sharing: { mode: 'private' } });
    const copy = duplicateTask(w.data, w.ctx(w.ben), newEffects(), parent.id);
    expect(w.data.tasks.filter((t) => t.parent_id === copy.id).map((t) => t.title)).toEqual(['Open child']);
  });

  it('leaves out everything beneath a subtask it could not copy, rather than leaving strays', () => {
    const w = world();
    const root = w.add(w.ann, { title: 'Root', sharing: { mode: 'workspace' } });
    const hidden = w.add(w.ann, { title: 'Hidden middle', parent_id: root.id, sharing: { mode: 'private' } });
    const shown = w.add(w.ann, { title: 'Shown below', parent_id: hidden.id, sharing: { mode: 'users', user_ids: [w.ben.id] } });
    w.add(w.ann, { title: 'Shown further below', parent_id: shown.id });
    const countBefore = w.data.tasks.length;

    const copy = duplicateTask(w.data, w.ctx(w.ben), newEffects(), root.id);

    // Only the root could be copied: the tasks Ben sees further down hang off one he does not.
    const created = w.data.tasks.slice(countBefore);
    expect(created.map((t) => t.title)).toEqual(['Root (copy)']);
    const all = new Set(w.data.tasks.map((t) => t.id));
    for (const t of w.data.tasks) if (t.parent_id) expect(all.has(t.parent_id), `${t.title} points at a parent that does not exist`).toBe(true);
    expect(copy.parent_id).toBeNull();
  });
});

describe('ops: deleting, restoring and purging', () => {
  it('moves a task and its subtasks to the trash, and brings them back together', () => {
    const w = world();
    const parent = w.add(w.ann, { title: 'Parent', children: [{ title: 'Child', children: [{ title: 'Grandchild' }] }] });
    const fx = newEffects();
    const gone = deleteTask(w.data, w.ctx(w.ann), fx, parent.id);
    expect(gone).toHaveLength(3);
    expect(w.see(w.ann)).toHaveLength(0);
    expect(fx.events).toEqual([{ task_id: parent.id, type: 'deleted', data: { count: 3 } }]);
    expect(ids(trashRoots(w.data, w.ann.id, 'owner', w.tree))).toEqual([parent.id]);

    restoreTask(w.data, w.ctx(w.ann), newEffects(), parent.id);
    expect(w.see(w.ann).map((t) => t.title).sort()).toEqual(['Child', 'Grandchild', 'Parent']);
    expect(trashRoots(w.data, w.ann.id, 'owner', w.tree)).toHaveLength(0);
  });

  it('lets only the creator, or the workspace owner, delete', () => {
    const w = world();
    const bens = w.add(w.ben, { title: "Ben's", sharing: { mode: 'workspace' } });
    expect(refused(() => deleteTask(w.data, w.ctx(w.cat), newEffects(), bens.id))).toMatchObject({ code: 'forbidden', status: 403 });
    expect(w.stored(bens.id).deleted_at).toBeNull();
    deleteTask(w.data, w.ctx(w.ann), newEffects(), bens.id); // Ann owns the workspace and can see it
    expect(w.stored(bens.id).deleted_at).not.toBeNull();
  });

  it('restores a subtask on its own to the top level when its parent is still in the trash', () => {
    const w = world();
    const parent = w.add(w.ann, { title: 'Parent', children: [{ title: 'Child' }] });
    const child = w.data.tasks.find((t) => t.parent_id === parent.id)!;
    deleteTask(w.data, w.ctx(w.ann), newEffects(), parent.id);
    restoreTask(w.data, w.ctx(w.ann), newEffects(), child.id);
    expect(w.stored(child.id)).toMatchObject({ parent_id: null, deleted_at: null });
    expect(w.stored(parent.id).deleted_at).not.toBeNull();
  });

  it('keeps a subtask that was deleted earlier in the trash when its parent is restored', () => {
    const w = world();
    const parent = w.add(w.ann, { title: 'Parent', children: [{ title: 'Deleted first' }, { title: 'Deleted with parent' }] });
    const [first, second] = w.data.tasks.filter((t) => t.parent_id === parent.id).sort((a, b) => a.position - b.position);
    deleteTask(w.data, w.ctx(w.ann), newEffects(), first.id);
    deleteTask(w.data, w.ctx(w.ann), newEffects(), parent.id);
    expect(ids(trashRoots(w.data, w.ann.id, 'owner', w.tree)).sort()).toEqual([first.id, parent.id].sort());

    restoreTask(w.data, w.ctx(w.ann), newEffects(), parent.id);
    expect(w.stored(parent.id).deleted_at).toBeNull();
    expect(w.stored(second.id).deleted_at).toBeNull();
    expect(w.stored(first.id).deleted_at).not.toBeNull();
    expect(ids(trashRoots(w.data, w.ann.id, 'owner', w.tree))).toEqual([first.id]);
  });

  it('purges a trashed task and everything under it for good', () => {
    const w = world();
    const keep = w.add(w.ann, { title: 'Keep' });
    const parent = w.add(w.ann, { title: 'Parent', children: [{ title: 'Child' }] });
    expect(refused(() => purgeTask(w.data, w.ctx(w.ann), newEffects(), parent.id)).code).toBe('not_found'); // not in the trash yet
    deleteTask(w.data, w.ctx(w.ann), newEffects(), parent.id);
    const fx = newEffects();
    const gone = purgeTask(w.data, w.ctx(w.ann), fx, parent.id);
    expect(gone).toHaveLength(2);
    expect([...fx.removed].sort()).toEqual([...gone].sort());
    expect(ids(w.data.tasks)).toEqual([keep.id]);
    expect(refused(() => restoreTask(w.data, w.ctx(w.ann), newEffects(), parent.id)).code).toBe('not_found');
  });

  it("shows a member their own trash, and not other people's", () => {
    const w = world();
    const bens = w.add(w.ben, { title: "Ben's" });
    const cats = w.add(w.cat, { title: "Cat's" });
    deleteTask(w.data, w.ctx(w.ben), newEffects(), bens.id);
    deleteTask(w.data, w.ctx(w.cat), newEffects(), cats.id);
    expect(ids(trashRoots(w.data, w.ben.id, 'member', w.tree))).toEqual([bens.id]);
    expect(refused(() => restoreTask(w.data, w.ctx(w.ben), newEffects(), cats.id)).code).toBe('not_found');
    expect(refused(() => purgeTask(w.data, w.ctx(w.ben), newEffects(), cats.id)).code).toBe('not_found');
  });

  it("keeps a member's private task private in the trash, even from the workspace owner", () => {
    const w = world();
    const secret = w.add(w.ben, { title: "Ben's PRIVATE task", notes: 'Private notes' });
    const shared = w.add(w.ben, { title: "Ben's shared task", sharing: { mode: 'workspace' } });
    const underShared = w.add(w.ben, { title: 'Under a shared parent', parent_id: w.add(w.ann, { title: "Ann's shared", sharing: { mode: 'workspace' } }).id });
    for (const t of [secret, shared, underShared]) deleteTask(w.data, w.ctx(w.ben), newEffects(), t.id);

    // Ann could never see the private task while it was live. Deleting it must not reveal it to her.
    const annsTrash = trashRoots(w.data, w.ann.id, 'owner', w.tree);
    expect(JSON.stringify(annsTrash)).not.toContain('PRIVATE');
    expect(ids(annsTrash).sort()).toEqual([shared.id, underShared.id].sort());
    expect(refused(() => restoreTask(w.data, w.ctx(w.ann), newEffects(), secret.id)).code).toBe('not_found');
    expect(refused(() => purgeTask(w.data, w.ctx(w.ann), newEffects(), secret.id)).code).toBe('not_found');
    expect(w.stored(secret.id).deleted_at).not.toBeNull();

    // She can still manage the trashed tasks she could see, and Ben can manage all of his own.
    restoreTask(w.data, w.ctx(w.ann), newEffects(), shared.id);
    expect(w.stored(shared.id).deleted_at).toBeNull();
    expect(ids(trashRoots(w.data, w.ben.id, 'member', w.tree)).sort()).toEqual([secret.id, underShared.id].sort());
    restoreTask(w.data, w.ctx(w.ben), newEffects(), secret.id);
    expect(w.seen(w.ben, secret.id)).toBeDefined();
    expect(w.seen(w.ann, secret.id)).toBeUndefined();
  });
});

// ---------------------------------------------------------------- ops: properties, views, templates

describe('ops: properties', () => {
  it('creates a property and refuses a second one with the same name', () => {
    const w = world();
    const p = w.prop(w.ben, { name: ' Stage ', type: 'select', options: [{ label: 'Plan' }, { label: 'plan' }, { label: ' ' }, { label: 'Build', color: 'red' }] });
    expect(p).toMatchObject({ name: 'Stage', type: 'select', created_by: w.ben.id });
    expect(p.options.map((o) => o.label)).toEqual(['Plan', 'Build']); // the repeat and the blank are dropped
    expect(p.options[1].color).toBe('red');
    expect(refused(() => w.prop(w.ann, { name: 'STAGE', type: 'text' }))).toMatchObject({ code: 'conflict', status: 409 });
    expect(refused(() => w.prop(w.ann, { name: '', type: 'text' })).code).toBe('invalid');
    expect(refused(() => w.prop(w.ann, { name: 'Odd', type: 'colour' as never })).code).toBe('invalid');
    expect(w.prop(w.ann, { name: 'Plain', type: 'text', options: [{ label: 'ignored' }] }).options).toEqual([]);
  });

  it('renames, and keeps option ids across an update', () => {
    const w = world();
    const p = w.prop(w.ann, { name: 'Stage', type: 'select', options: [{ label: 'Plan' }, { label: 'Build' }] });
    const [plan, build] = p.options;
    const updated = updateProperty(w.data, w.ctx(w.ben), newEffects(), p.id, {
      name: 'Phase',
      options: [{ id: build.id, label: 'Building' }, { id: plan.id, label: 'Plan' }, { label: 'Ship' }],
    });
    expect(updated.name).toBe('Phase');
    expect(updated.options.map((o) => [o.id === plan.id || o.id === build.id, o.label])).toEqual([[true, 'Building'], [true, 'Plan'], [false, 'Ship']]);
    expect(updated.options[0].id).toBe(build.id);
    expect(refused(() => updateProperty(w.data, w.ctx(w.ann), newEffects(), p.id, { type: 'text' })).message).toContain('cannot change type');
    expect(refused(() => updateProperty(w.data, w.ctx(w.ann), newEffects(), 'p_nosuchprop22', { name: 'x' })).code).toBe('not_found');
  });

  it('removes a dropped option from every task and template that used it', () => {
    const w = world();
    const stage = w.prop(w.ann, { name: 'Stage', type: 'select', options: [{ label: 'Plan' }, { label: 'Build' }] });
    const tags = w.prop(w.ann, { name: 'Tags', type: 'multi_select', options: [{ label: 'Red' }, { label: 'Blue' }] });
    const build = stage.options[1];
    const blue = tags.options[1];
    const a = w.add(w.ann, { title: 'A', props: { Stage: 'Plan', Tags: ['Red', 'Blue'] } });
    const b = w.add(w.ann, { title: 'B', props: { Stage: 'Build' } });
    const tpl = createTemplate(w.data, w.ctx(w.ann), { name: 'T', props: { Stage: 'Plan' } });

    const fx = newEffects();
    updateProperty(w.data, w.ctx(w.ann), fx, stage.id, { options: [{ id: build.id, label: 'Build' }] });
    updateProperty(w.data, w.ctx(w.ann), fx, tags.id, { options: [{ id: blue.id, label: 'Blue' }] });

    expect(w.stored(a.id).props).toEqual({ [tags.id]: [blue.id] });
    expect(w.stored(b.id).props).toEqual({ [stage.id]: build.id });
    expect(tpl.props).toEqual({});
    expect(fx.touched.has(a.id)).toBe(true);
    expect(fx.touched.has(b.id)).toBe(false);
  });

  it('deletes a property from tasks, templates and views, for its creator or the workspace owner only', () => {
    const w = world();
    const p = w.prop(w.ben, { name: 'Client', type: 'text' });
    const task = w.add(w.ben, { title: 'Has it', props: { Client: 'Acme' } });
    const view = createView(w.data, w.ctx(w.ben), {
      name: 'By client',
      config: { group_by: `prop:${p.id}`, visible_fields: ['due_date', `prop:${p.id}`], sort: [{ field: `prop:${p.id}`, dir: 'asc' }, { field: 'title', dir: 'asc' }] },
    });
    expect(refused(() => deleteProperty(w.data, w.ctx(w.cat), newEffects(), p.id))).toMatchObject({ code: 'forbidden' });
    const fx = newEffects();
    deleteProperty(w.data, w.ctx(w.ann), fx, p.id);
    expect(w.data.properties).toHaveLength(0);
    expect(w.stored(task.id).props).toEqual({});
    expect(fx.touched.has(task.id)).toBe(true);
    expect(view.config).toMatchObject({ group_by: null, visible_fields: ['due_date'], sort: [{ field: 'title', dir: 'asc' }] });
  });
});

describe('ops: views', () => {
  it('creates a view with sensible settings and lets only its owner change it', () => {
    const w = world();
    const view = createView(w.data, w.ctx(w.ann), { name: ' Mine ', icon: '📌', shared_with: 'workspace' });
    expect(view).toMatchObject({ name: 'Mine', owner_id: w.ann.id, parent_id: null, shared_with: 'workspace' });
    expect(view.config).toMatchObject({ layout: 'list', hierarchy: 'tree', show_closed: false, inherit_parent_filter: true });
    expect(refused(() => createView(w.data, w.ctx(w.ann), { name: '  ' })).code).toBe('invalid');

    expect(refused(() => updateView(w.data, w.ctx(w.ben), view.id, { name: 'Taken over' }))).toMatchObject({ code: 'forbidden', status: 403 });
    expect(refused(() => deleteView(w.data, w.ctx(w.ben), view.id)).code).toBe('forbidden');
    expect(view.name).toBe('Mine');

    updateView(w.data, w.ctx(w.ann), view.id, { name: 'Renamed', config: { layout: 'board', show_closed: true } });
    expect(view).toMatchObject({ name: 'Renamed', config: { layout: 'board', show_closed: true, hierarchy: 'tree' } });
  });

  it('hides a view from people it is not shared with, and from the agent unless it is named', () => {
    const w = world();
    const mine = createView(w.data, w.ctx(w.ann), { name: 'Private view' });
    const forAll = createView(w.data, w.ctx(w.ann), { name: 'For all', shared_with: 'workspace' });
    const forBen = createView(w.data, w.ctx(w.ann), { name: 'For Ben', shared_with: [w.ben.id, 'claude'] });

    expect(ids(projectViews(w.data, w.ben.id)).sort()).toEqual([forAll.id, forBen.id].sort());
    expect(ids(projectViews(w.data, w.cat.id))).toEqual([forAll.id]);
    expect(ids(projectViews(w.data, w.claude.id, 'agent'))).toEqual([forBen.id]);
    expect(canSeeView(forAll, w.claude.id, 'agent')).toBe(false);
    expect(refused(() => updateView(w.data, w.ctx(w.cat), mine.id, { name: 'x' })).code).toBe('not_found');
    expect(refused(() => duplicateView(w.data, w.ctx(w.cat), mine.id)).code).toBe('not_found');
  });

  it(`nests views ${MAX_VIEW_DEPTH} levels and refuses one more, on create and on move`, () => {
    const w = world();
    const chain = [createView(w.data, w.ctx(w.ann), { name: 'v0' })];
    for (let d = 1; d <= MAX_VIEW_DEPTH; d++) chain.push(createView(w.data, w.ctx(w.ann), { name: `v${d}`, parent_id: chain[d - 1].id }));
    expect(refused(() => createView(w.data, w.ctx(w.ann), { name: 'too deep', parent_id: chain[MAX_VIEW_DEPTH].id })).message).toBe('Views nest at most 4 levels deep.');

    const pair = createView(w.data, w.ctx(w.ann), { name: 'pair' });
    createView(w.data, w.ctx(w.ann), { name: 'pair child', parent_id: pair.id });
    expect(refused(() => updateView(w.data, w.ctx(w.ann), pair.id, { parent_id: chain[MAX_VIEW_DEPTH - 1].id })).code).toBe('invalid');
    expect(refused(() => updateView(w.data, w.ctx(w.ann), chain[0].id, { parent_id: chain[2].id })).message).toBe('A view cannot move inside itself.');
    // Nobody can nest a view under someone else's.
    expect(refused(() => createView(w.data, w.ctx(w.ben), { name: 'squatter', parent_id: chain[0].id })).code).toBe('not_found');
  });

  it('deletes a view together with the views inside it', () => {
    const w = world();
    const parent = createView(w.data, w.ctx(w.ann), { name: 'Parent' });
    const child = createView(w.data, w.ctx(w.ann), { name: 'Child', parent_id: parent.id });
    const other = createView(w.data, w.ctx(w.ann), { name: 'Other' });
    expect(deleteView(w.data, w.ctx(w.ann), parent.id).sort()).toEqual([parent.id, child.id].sort());
    expect(ids(w.data.views)).toEqual([other.id]);
  });

  it("duplicates someone else's shared view into a view of your own that selects the same tasks", () => {
    const w = world();
    const parent = createView(w.data, w.ctx(w.ann), { name: 'Open', config: { filter: and({ field: 'status', op: 'is', value: '@open' }) } });
    const child = createView(w.data, w.ctx(w.ann), {
      name: 'Mine this week',
      parent_id: parent.id,
      shared_with: 'workspace',
      config: { filter: and({ field: 'assignee', op: 'is', value: '@me' }) },
    });
    const copy = duplicateView(w.data, w.ctx(w.ben), child.id);
    expect(copy).toMatchObject({ name: 'Mine this week', owner_id: w.ben.id, parent_id: null, shared_with: 'none' });
    // The parent was not shared, so its filter is folded into the copy.
    expect(copy.config.filter).toEqual(and(parent.config.filter, child.config.filter));

    const own = duplicateView(w.data, w.ctx(w.ann), child.id);
    expect(own).toMatchObject({ name: 'Mine this week (copy)', parent_id: parent.id });
    expect(own.config.filter).toEqual(child.config.filter);
  });
});

describe('ops: templates', () => {
  it('stamps a template onto a new task, and lets the request override it', () => {
    const w = world();
    w.prop(w.ann, { name: 'Stage', type: 'select', options: [{ label: 'Plan' }, { label: 'Build' }] });
    const stage = w.data.properties[0];
    const tpl = createTemplate(w.data, w.ctx(w.ann), {
      name: 'Weekly review',
      shared: true,
      props: { Stage: 'Plan' },
      defaults: { title: 'Weekly review', status: 'in_progress', assignee_id: w.ben.id, due_in_days: 3, notes: 'Agenda', sharing: { mode: 'workspace' }, recurrence: { freq: 'weekly', interval: 1, mode: 'reset', anchor: 'schedule' } },
    });
    const fx = newEffects();
    const task = w.add(w.cat, { template_id: tpl.id }, fx);
    expect(task).toMatchObject({
      title: 'Weekly review',
      status: 'in_progress',
      assignee_id: w.ben.id,
      due_date: '2026-03-07',
      sharing: { mode: 'workspace' },
      template_id: tpl.id,
      notes_excerpt: 'Agenda',
      props: { [stage.id]: stage.options[0].id },
      recurrence: { freq: 'weekly', interval: 1, mode: 'reset', anchor: 'schedule' },
    });
    expect(fx.events[0]).toEqual({ task_id: task.id, type: 'created', data: { template: 'Weekly review' } });

    const custom = w.add(w.cat, { template_id: tpl.id, title: 'Custom', due_date: null, assignee_id: null, props: { Stage: 'Build' }, sharing: null, recurrence: null });
    expect(custom).toMatchObject({ title: 'Custom', due_date: null, assignee_id: null, sharing: null, recurrence: null, props: { [stage.id]: stage.options[1].id } });
  });

  it("will not use a template the actor cannot see", () => {
    const w = world();
    const mine = createTemplate(w.data, w.ctx(w.ann), { name: 'Private template', defaults: { title: 'From private' } });
    expect(refused(() => w.add(w.ben, { template_id: mine.id })).code).toBe('not_found');
    expect(ids(projectTemplates(w.data, w.ben.id))).toEqual([]);
    expect(refused(() => updateTemplate(w.data, w.ctx(w.ben), mine.id, { name: 'x' })).code).toBe('not_found');
  });

  it('lets only the creator, or the workspace owner, change a shared template', () => {
    const w = world();
    const tpl = createTemplate(w.data, w.ctx(w.ben), { name: 'Shared', shared: true });
    expect(refused(() => updateTemplate(w.data, w.ctx(w.cat), tpl.id, { name: 'x' })).code).toBe('forbidden');
    expect(refused(() => deleteTemplate(w.data, w.ctx(w.cat), tpl.id)).code).toBe('forbidden');
    updateTemplate(w.data, w.ctx(w.ann), tpl.id, { name: 'Renamed by the owner' });
    expect(tpl.name).toBe('Renamed by the owner');
  });

  it(`nests folders ${MAX_TEMPLATE_DEPTH} levels, puts templates only in folders, and moves a hidden folder's templates to the top`, () => {
    const w = world();
    const folders = [createTemplate(w.data, w.ctx(w.ann), { name: 'f0', kind: 'folder' })];
    for (let d = 1; d <= MAX_TEMPLATE_DEPTH; d++) folders.push(createTemplate(w.data, w.ctx(w.ann), { name: `f${d}`, kind: 'folder', parent_id: folders[d - 1].id }));
    expect(refused(() => createTemplate(w.data, w.ctx(w.ann), { name: 'too deep', parent_id: folders[MAX_TEMPLATE_DEPTH].id })).code).toBe('invalid');

    const tpl = createTemplate(w.data, w.ctx(w.ann), { name: 'In a private folder', parent_id: folders[0].id, shared: true });
    expect(refused(() => createTemplate(w.data, w.ctx(w.ann), { name: 'Under a template', parent_id: tpl.id })).message).toBe('Templates can only go inside folders.');
    // Ben sees the shared template, but not the private folder it sits in.
    expect(projectTemplates(w.data, w.ben.id)).toMatchObject([{ id: tpl.id, parent_id: null }]);
    expect(deleteTemplate(w.data, w.ctx(w.ann), folders[0].id)).toHaveLength(MAX_TEMPLATE_DEPTH + 2);
    expect(w.data.templates).toHaveLength(0);
  });
});

describe('ops: clearing the example content', () => {
  it("removes a person's own examples and keeps real work that was filed under them", () => {
    const w = world();
    const sample = w.add(w.ben, { title: 'Example project', sample: true, children: [{ title: 'Example step', sample: true }] });
    const real = w.add(w.ben, { title: 'Real task', parent_id: sample.id });
    const anns = w.add(w.ann, { title: "Ann's example", sample: true });
    const view = createView(w.data, w.ctx(w.ben), { name: 'Example view', sample: true });
    const kept = createView(w.data, w.ctx(w.ben), { name: 'Real view', parent_id: view.id });
    createTemplate(w.data, w.ctx(w.ben), { name: 'Example template', sample: true });

    const fx = newEffects();
    expect(clearSamples(w.data, w.ctx(w.ben), fx)).toEqual({ tasks: 2, views: 1, templates: 1 });
    expect(w.data.tasks.map((t) => t.title).sort()).toEqual(["Ann's example", 'Real task']);
    expect(w.stored(real.id).parent_id).toBeNull();
    expect(fx.removed.has(sample.id)).toBe(true);
    expect(fx.touched.has(real.id)).toBe(true);
    expect(w.data.views).toMatchObject([{ id: kept.id, parent_id: null }]);
    expect(w.data.templates).toHaveLength(0);

    // The workspace owner clears everyone's.
    expect(clearSamples(w.data, w.ctx(w.ann), newEffects()).tasks).toBe(1);
    expect(ids(w.data.tasks)).toEqual([real.id]);
    expect(w.stored(anns.id)).toBeUndefined();
  });
});

// ---------------------------------------------------------------- filters

describe('filters: each kind of field', () => {
  function setUp() {
    const w = world();
    const client = w.prop(w.ann, { name: 'Client', type: 'text' });
    const size = w.prop(w.ann, { name: 'Size', type: 'number' });
    const stage = w.prop(w.ann, { name: 'Stage', type: 'select', options: [{ label: 'Plan' }, { label: 'Build' }] });
    const tags = w.prop(w.ann, { name: 'Tags', type: 'multi_select', options: [{ label: 'Red' }, { label: 'Blue' }, { label: 'Green' }] });
    const review = w.prop(w.ann, { name: 'Review on', type: 'date' });
    const signed = w.prop(w.ann, { name: 'Signed off', type: 'checkbox' });
    const reviewer = w.prop(w.ann, { name: 'Reviewer', type: 'person' });
    const link = w.prop(w.ann, { name: 'Link', type: 'url' });

    const alpha = w.add(w.ann, {
      title: 'Alpha report',
      due_date: '2026-03-04',
      due_time: '14:00',
      assignee_id: w.ann.id,
      notes: 'Has notes',
      sharing: { mode: 'workspace' },
      recurrence: { freq: 'weekly', interval: 1, mode: 'reset', anchor: 'schedule' },
      props: { Client: 'Acme Corp', Size: 5, Stage: 'Plan', Tags: ['Red', 'Blue'], 'Review on': '2026-03-10', 'Signed off': true, Reviewer: w.ben.id, Link: 'https://example.test/alpha' },
    });
    const beta = w.add(w.ann, { title: 'Beta launch', due_date: '2026-03-01', assignee_id: w.ben.id, status: 'in_progress', props: { Client: 'Globex', Size: 12, Stage: 'Build', Tags: ['Green'] } });
    const gamma = w.add(w.ann, { title: 'Gamma cleanup', due_date: '2026-02-20', status: 'complete', props: { Size: 0 } });
    const delta = w.add(w.ann, { title: 'Delta idea', parent_id: alpha.id, status: 'blocked' });
    const epsilon = w.add(w.ann, { title: 'Epsilon detail', parent_id: delta.id, due_date: '2026-03-12', status: 'needs_review' });

    const tasks = w.see(w.ann);
    const f = w.fctx(w.ann);
    const p = (def: PropertyDef) => `prop:${def.id}` as const;
    /** Titles of the tasks a single condition selects, in a stable order. */
    const pick = (field: string, op: string, value?: unknown, who: FilterContext = f) =>
      tasks.filter((t) => matchesCondition(t, { field, op, value } as never, who)).map((t) => t.title.split(' ')[0]).sort();
    return { w, tasks, f, pick, p, client, size, stage, tags, review, signed, reviewer, link, alpha, beta, gamma, delta, epsilon };
  }

  it('text: the title and text properties', () => {
    const { pick, p, client, link } = setUp();
    expect(pick('title', 'contains', 'LAUNCH')).toEqual(['Beta']);
    expect(pick('title', 'not_contains', 'a ')).toEqual(['Epsilon']);
    expect(pick('title', 'not_contains', 'report')).toEqual(['Beta', 'Delta', 'Epsilon', 'Gamma']);
    expect(pick('title', 'is', 'beta launch')).toEqual(['Beta']);
    expect(pick('title', 'is_not', 'Beta launch')).toEqual(['Alpha', 'Delta', 'Epsilon', 'Gamma']);
    expect(pick('title', 'contains', '')).toHaveLength(5);
    expect(pick(p(client), 'contains', 'acme')).toEqual(['Alpha', 'Delta', 'Epsilon']); // inherited by the subtasks
    expect(pick(p(client), 'is_empty')).toEqual(['Gamma']);
    expect(pick(p(client), 'is_not_empty')).toEqual(['Alpha', 'Beta', 'Delta', 'Epsilon']);
    expect(pick(p(link), 'contains', 'example.test')).toEqual(['Alpha', 'Delta', 'Epsilon']);
  });

  it('status: single statuses, lists, and the open and closed tokens', () => {
    const { pick } = setUp();
    expect(pick('status', 'is', 'blocked')).toEqual(['Delta']);
    expect(pick('status', 'is', '@open')).toEqual(['Alpha', 'Beta', 'Delta', 'Epsilon']);
    expect(pick('status', 'is', '@closed')).toEqual(['Gamma']);
    expect(pick('status', 'is_not', '@open')).toEqual(['Gamma']);
    expect(pick('status', 'in', ['blocked', 'needs_review'])).toEqual(['Delta', 'Epsilon']);
    expect(pick('status', 'in', ['@closed', 'in_progress'])).toEqual(['Beta', 'Gamma']);
    expect(pick('status', 'not_in', ['not_started', 'complete'])).toEqual(['Beta', 'Delta', 'Epsilon']);
  });

  it('dates: comparisons, tokens and presets', () => {
    const { pick, p, review } = setUp();
    expect(pick('due_date', 'is', '@today')).toEqual(['Alpha']);
    expect(pick('due_date', 'is', '2026-03-01')).toEqual(['Beta']);
    expect(pick('due_date', 'before', '@today')).toEqual(['Beta', 'Gamma']);
    expect(pick('due_date', 'on_or_before', '@today')).toEqual(['Alpha', 'Beta', 'Gamma']);
    expect(pick('due_date', 'after', '@today')).toEqual(['Epsilon']);
    expect(pick('due_date', 'on_or_after', { offset_days: -3 })).toEqual(['Alpha', 'Beta', 'Epsilon']);
    expect(pick('due_date', 'is_empty')).toEqual(['Delta']);
    expect(pick('due_date', 'is_not', '@today')).toEqual(['Beta', 'Delta', 'Epsilon', 'Gamma']);
    // Overdue means late and still open: the completed task from February is not overdue.
    expect(pick('due_date', 'within', 'overdue')).toEqual(['Beta']);
    // Before today has no lower bound and, unlike Overdue, keeps closed tasks; after today has no upper bound.
    expect(pick('due_date', 'within', 'before_today')).toEqual(['Beta', 'Gamma']);
    expect(pick('due_date', 'within', 'today')).toEqual(['Alpha']);
    expect(pick('due_date', 'within', 'after_today')).toEqual(['Epsilon']);
    expect(pick('due_date', 'within', 'this_week')).toEqual(['Alpha', 'Beta']);
    expect(pick('due_date', 'within', 'next_week')).toEqual(['Epsilon']);
    expect(pick('due_date', 'within', 'next_7_days')).toEqual(['Alpha']);
    expect(pick('due_date', 'within', 'next_14_days')).toEqual(['Alpha', 'Epsilon']);
    expect(pick('due_date', 'within', 'past_30_days')).toEqual(['Alpha', 'Beta', 'Gamma']);
    expect(pick('due_date', 'within', 'this_month')).toEqual(['Alpha', 'Beta', 'Epsilon']);
    expect(pick('due_date', 'within', 'next_month')).toEqual([]);
    expect(pick(p(review), 'within', 'next_7_days')).toEqual(['Alpha', 'Delta', 'Epsilon']);
    expect(pick(p(review), 'after', '2026-03-10')).toEqual([]);
  });

  it('dates: "this week" follows the day the week starts on', () => {
    const { w, tasks } = setUp();
    // Sunday the 1st is in this week when weeks start on Sunday, and in last week when they start on Monday.
    const inWeek = (weekStartsOn: 0 | 1) =>
      tasks.filter((t) => matchesCondition(t, { field: 'due_date', op: 'within', value: 'this_week' }, w.fctx(w.ann, TODAY, weekStartsOn))).map((t) => t.title);
    expect(inWeek(0).sort()).toEqual(['Alpha report', 'Beta launch']);
    expect(inWeek(1)).toEqual(['Alpha report']);
  });

  it('instants: created, updated and completed are compared as dates in the workspace time zone', () => {
    const { pick } = setUp();
    expect(pick('created_at', 'is', '@today')).toHaveLength(5);
    expect(pick('created_at', 'before', '@today')).toEqual([]);
    expect(pick('completed_at', 'is_not_empty')).toEqual(['Gamma']);
    expect(pick('completed_at', 'within', 'today')).toEqual(['Gamma']);
    expect(pick('updated_at', 'within', 'past_7_days')).toHaveLength(5);
  });

  it('people: ids, "@me", lists and nobody', () => {
    const { w, pick, p, reviewer } = setUp();
    expect(pick('assignee', 'is', '@me')).toEqual(['Alpha']);
    expect(pick('assignee', 'is', '@me', w.fctx(w.ben))).toEqual(['Beta']);
    expect(pick('assignee', 'is', w.ben.id)).toEqual(['Beta']);
    expect(pick('assignee', 'is_not', '@me')).toEqual(['Beta', 'Delta', 'Epsilon', 'Gamma']);
    expect(pick('assignee', 'is_empty')).toEqual(['Delta', 'Epsilon', 'Gamma']);
    expect(pick('assignee', 'is', '@none')).toEqual(['Delta', 'Epsilon', 'Gamma']);
    expect(pick('assignee', 'in', ['@me', w.ben.id])).toEqual(['Alpha', 'Beta']);
    expect(pick('assignee', 'not_in', ['@me', w.ben.id])).toEqual(['Delta', 'Epsilon', 'Gamma']);
    expect(pick('owner', 'is', '@me')).toHaveLength(5);
    expect(pick('owner', 'is', '@me', w.fctx(w.ben))).toEqual([]);
    expect(pick(p(reviewer), 'is', '@me', w.fctx(w.ben))).toEqual(['Alpha', 'Delta', 'Epsilon']);
  });

  it('yes/no: the built-in flags and checkboxes', () => {
    const { pick, p, signed } = setUp();
    expect(pick('recurring', 'is_true')).toEqual(['Alpha']);
    expect(pick('has_children', 'is_true')).toEqual(['Alpha', 'Delta']);
    expect(pick('top_level', 'is_true')).toEqual(['Alpha', 'Beta', 'Gamma']);
    expect(pick('top_level', 'is_false')).toEqual(['Delta', 'Epsilon']);
    expect(pick('shared', 'is_true')).toEqual(['Alpha', 'Delta', 'Epsilon']);
    expect(pick('has_notes', 'is_true')).toEqual(['Alpha']);
    expect(pick('has_notes', 'is', false)).toEqual(['Beta', 'Delta', 'Epsilon', 'Gamma']);
    expect(pick(p(signed), 'is_true')).toEqual(['Alpha', 'Delta', 'Epsilon']);
    expect(pick(p(signed), 'is_false')).toEqual(['Beta', 'Gamma']);
    expect(pick(p(signed), 'is_empty')).toEqual(['Beta', 'Gamma']);
  });

  it('numbers', () => {
    const { pick, p, size } = setUp();
    expect(pick(p(size), 'is', 5)).toEqual(['Alpha', 'Delta', 'Epsilon']);
    expect(pick(p(size), 'gt', 5)).toEqual(['Beta']);
    expect(pick(p(size), 'gte', '5')).toEqual(['Alpha', 'Beta', 'Delta', 'Epsilon']);
    expect(pick(p(size), 'lt', 5)).toEqual(['Gamma']);
    expect(pick(p(size), 'lte', 0)).toEqual(['Gamma']); // zero is a value, not empty
    expect(pick(p(size), 'is_empty')).toEqual([]);
    expect(pick(p(size), 'is_not', 12)).toEqual(['Alpha', 'Delta', 'Epsilon', 'Gamma']);
  });

  it('select and multi-select', () => {
    const { pick, p, stage, tags } = setUp();
    const [plan, build] = stage.options;
    const [red, blue, green] = tags.options;
    expect(pick(p(stage), 'is', plan.id)).toEqual(['Alpha', 'Delta', 'Epsilon']);
    expect(pick(p(stage), 'is_not', plan.id)).toEqual(['Beta', 'Gamma']);
    expect(pick(p(stage), 'in', [plan.id, build.id])).toEqual(['Alpha', 'Beta', 'Delta', 'Epsilon']);
    expect(pick(p(stage), 'not_in', [build.id])).toEqual(['Alpha', 'Delta', 'Epsilon', 'Gamma']);
    expect(pick(p(stage), 'is_empty')).toEqual(['Gamma']);
    expect(pick(p(tags), 'contains', [green.id, red.id])).toEqual(['Alpha', 'Beta', 'Delta', 'Epsilon']);
    expect(pick(p(tags), 'contains', blue.id)).toEqual(['Alpha', 'Delta', 'Epsilon']);
    expect(pick(p(tags), 'contains_all', [red.id, blue.id])).toEqual(['Alpha', 'Delta', 'Epsilon']);
    expect(pick(p(tags), 'contains_all', [red.id, green.id])).toEqual([]);
    expect(pick(p(tags), 'not_contains', [red.id])).toEqual(['Beta', 'Gamma']);
    expect(pick(p(tags), 'is_empty')).toEqual(['Gamma']);
  });

  it('tasks: the parent, and anything above', () => {
    const { pick, alpha, delta } = setUp();
    expect(pick('parent', 'is', alpha.id)).toEqual(['Delta']);
    expect(pick('parent', 'is_empty')).toEqual(['Alpha', 'Beta', 'Gamma']);
    expect(pick('parent', 'in', [alpha.id, delta.id])).toEqual(['Delta', 'Epsilon']);
    expect(pick('ancestor', 'is', alpha.id)).toEqual(['Delta', 'Epsilon']);
    expect(pick('ancestor', 'is_not', alpha.id)).toEqual(['Alpha', 'Beta', 'Gamma']);
    expect(pick('ancestor', 'is', delta.id)).toEqual(['Epsilon']);
  });

  it('ignores a condition on a property that no longer exists', () => {
    const { pick } = setUp();
    expect(pick('prop:p_removedprop22', 'is', 'anything')).toHaveLength(5);
  });
});

describe('filters: groups, views and sorting', () => {
  function setUp() {
    const w = world();
    const a = w.add(w.ann, { title: 'A', assignee_id: w.ann.id, due_date: '2026-03-04', sharing: { mode: 'workspace' } });
    const b = w.add(w.ann, { title: 'B', assignee_id: w.ben.id, due_date: '2026-03-06', status: 'blocked', sharing: { mode: 'workspace' } });
    const c = w.add(w.ann, { title: 'C', assignee_id: w.ben.id, due_date: '2026-04-20', sharing: { mode: 'workspace' } });
    const d = w.add(w.ann, { title: 'D', status: 'complete', due_date: '2026-03-05', sharing: { mode: 'workspace' } });
    const e = w.add(w.ben, { title: 'E', assignee_id: w.ben.id, due_date: '2026-03-05' }); // private to Ben
    return { w, a, b, c, d, e };
  }
  const titles = (tasks: Task[], matched: Set<ID>) => tasks.filter((t) => matched.has(t.id)).map((t) => t.title).sort();

  it('combines conditions with and, or, and groups inside groups', () => {
    const { w } = setUp();
    const tasks = w.see(w.ann);
    const f = w.fctx(w.ann);
    const match = (filter: FilterGroup) => tasks.filter((t) => matchesFilter(t, filter, f)).map((t) => t.title).sort();

    expect(match(and({ field: 'assignee', op: 'is', value: w.ben.id }, { field: 'due_date', op: 'within', value: 'this_week' }))).toEqual(['B']);
    expect(match(or({ field: 'assignee', op: 'is', value: '@me' }, { field: 'status', op: 'is', value: 'blocked' }))).toEqual(['A', 'B']);
    // (assigned to Ben AND (due this week OR blocked)) OR completed
    expect(match(or(
      and({ field: 'assignee', op: 'is', value: w.ben.id }, or({ field: 'due_date', op: 'within', value: 'next_month' }, { field: 'status', op: 'is', value: 'blocked' })),
      { field: 'status', op: 'is', value: 'complete' },
    ))).toEqual(['B', 'C', 'D']);
    expect(match(and())).toEqual(['A', 'B', 'C', 'D']);
    expect(match(or())).toEqual(['A', 'B', 'C', 'D']);
    expect(tasks.filter((t) => matchesFilter(t, null, f))).toHaveLength(4);
  });

  it('joins filters, leaving out the empty ones', () => {
    const one = and({ field: 'status', op: 'is', value: '@open' });
    const two = and({ field: 'assignee', op: 'is', value: '@me' });
    expect(andFilters(null, and(), undefined).conditions).toEqual([]);
    expect(andFilters(and(), one)).toBe(one);
    expect(andFilters(one, two)).toEqual({ combinator: 'and', conditions: [one, two] });
  });

  it('merges filters into one flat "all of" group a person can edit', () => {
    const a = { field: 'assignee', op: 'is', value: '@me' } as const;
    const b = { field: 'due_date', op: 'within', value: 'today' } as const;
    const c = { field: 'status', op: 'is', value: '@open' } as const;
    const d = { field: 'title', op: 'contains', value: 'x' } as const;
    expect(mergeFilters(null, and(), undefined)).toEqual({ combinator: 'and', conditions: [] });
    expect(mergeFilters(and(a, b), and(c))).toEqual({ combinator: 'and', conditions: [a, b, c] });
    expect(mergeFilters(or(c), and(a))).toEqual({ combinator: 'and', conditions: [c, a] });
    expect(mergeFilters(and(a), or(c, d))).toEqual({ combinator: 'and', conditions: [a, { combinator: 'or', conditions: [c, d] }] });
  });

  it('hides closed tasks unless the view shows them or its filter asks about status', () => {
    const { w } = setUp();
    const tasks = w.see(w.ann);
    const f = w.fctx(w.ann);
    const flat = { hierarchy: 'flat' as const };
    expect(titles(tasks, evaluateView(tasks, { ...flat, show_closed: false }, and(), f).matched)).toEqual(['A', 'B', 'C']);
    expect(titles(tasks, evaluateView(tasks, { ...flat, show_closed: true }, and(), f).matched)).toEqual(['A', 'B', 'C', 'D']);
    expect(titles(tasks, evaluateView(tasks, { ...flat, show_closed: false }, and({ field: 'status', op: 'is', value: 'complete' }), f).matched)).toEqual(['D']);
    expect(titles(tasks, evaluateView(tasks, { ...flat, show_closed: false }, and({ field: 'completed_at', op: 'within', value: 'today' }), f).matched)).toEqual(['D']);
  });

  it('adds the ancestors of matches as context rows in tree mode, and none in flat mode', () => {
    const w = world();
    const top = w.add(w.ann, { title: 'Top' });
    const mid = w.add(w.ann, { title: 'Mid', parent_id: top.id });
    const hit = w.add(w.ann, { title: 'Hit', parent_id: mid.id, status: 'blocked' });
    const other = w.add(w.ann, { title: 'Other', status: 'blocked' });
    const tasks = w.see(w.ann);
    const filter = and({ field: 'status', op: 'is', value: 'blocked' });

    const tree = evaluateView(tasks, { show_closed: false, hierarchy: 'tree' }, filter, w.fctx(w.ann));
    expect([...tree.matched].sort()).toEqual([hit.id, other.id].sort());
    expect([...tree.context].sort()).toEqual([top.id, mid.id].sort());

    const flat = evaluateView(tasks, { show_closed: false, hierarchy: 'flat' }, filter, w.fctx(w.ann));
    expect(flat.context.size).toBe(0);

    // A matching ancestor is a match, not context.
    w.patch(w.ann, mid.id, { status: 'blocked' });
    const again = evaluateView(w.see(w.ann), { show_closed: false, hierarchy: 'tree' }, filter, w.fctx(w.ann));
    expect([...again.context]).toEqual([top.id]);
  });

  it("narrows a nested view by every ancestor view's filter, unless it opts out", () => {
    const { w } = setUp();
    const open = createView(w.data, w.ctx(w.ann), { name: 'Open', config: { filter: and({ field: 'status', op: 'is', value: '@open' }) } });
    const bens = createView(w.data, w.ctx(w.ann), { name: "Ben's", parent_id: open.id, config: { filter: and({ field: 'assignee', op: 'is', value: w.ben.id }) } });
    const soon = createView(w.data, w.ctx(w.ann), { name: 'Soon', parent_id: bens.id, config: { filter: and({ field: 'due_date', op: 'within', value: 'next_7_days' }) } });
    const loose = createView(w.data, w.ctx(w.ann), { name: 'Loose', parent_id: bens.id, config: { inherit_parent_filter: false, filter: and({ field: 'due_date', op: 'within', value: 'next_7_days' }) } });

    const tasks = w.see(w.ann);
    const f = w.fctx(w.ann);
    const run = (view: typeof open) => titles(tasks, evaluateView(tasks, view.config, resolveViewFilter(view, w.data.views), f).matched);
    expect(run(open)).toEqual(['A', 'B', 'C']);
    expect(run(bens)).toEqual(['B', 'C']);
    expect(run(soon)).toEqual(['B']);
    expect(run(loose)).toEqual(['A', 'B']); // only its own filter; D is closed and hidden
    expect(resolveViewFilter(soon, w.data.views)).toEqual(and(open.config.filter, bens.config.filter, soon.config.filter));
  });

  it('gives a shared view the filters it inherits when its parent was not shared with the reader', () => {
    const { w } = setUp();
    const open = createView(w.data, w.ctx(w.ann), { name: 'Open', config: { filter: and({ field: 'status', op: 'is', value: '@open' }) } });
    const mine = createView(w.data, w.ctx(w.ann), { name: 'Mine', parent_id: open.id, shared_with: 'workspace', config: { filter: and({ field: 'assignee', op: 'is', value: '@me' }) } });

    const bensViews = projectViews(w.data, w.ben.id);
    expect(bensViews).toHaveLength(1);
    expect(bensViews[0]).toMatchObject({ id: mine.id, parent_id: null, base_filter: open.config.filter });
    // For Ann the parent is right there, so nothing is added.
    expect(projectViews(w.data, w.ann.id).find((v) => v.id === mine.id)).not.toHaveProperty('base_filter');

    // The same view, read by two people: each sees their own tasks through it.
    const read = (viewer: User) => {
      const views = projectViews(w.data, viewer.id);
      const view = views.find((v) => v.id === mine.id)!;
      const tasks = w.see(viewer);
      return titles(tasks, evaluateView(tasks, view.config, resolveViewFilter(view, views), w.fctx(viewer)).matched);
    };
    expect(read(w.ann)).toEqual(['A']);
    expect(read(w.ben)).toEqual(['B', 'C', 'E']); // E is Ben's private task; Ann's reading never includes it
  });

  it('sorts by several rules, puts empty values last, and uses the time of day for due dates', () => {
    const w = world();
    const size = w.prop(w.ann, { name: 'Size', type: 'number' });
    const stage = w.prop(w.ann, { name: 'Stage', type: 'select', options: [{ label: 'Plan' }, { label: 'Build' }] });
    const make = (title: string, extra: CreateTaskInput = {}) => w.add(w.ann, { title, ...extra });
    make('late', { due_date: '2026-03-05', due_time: '16:00', assignee_id: w.cat.id, props: { Size: 3, Stage: 'Build' } });
    make('early', { due_date: '2026-03-05', due_time: '08:00', assignee_id: w.ben.id, props: { Size: 10, Stage: 'Plan' } });
    make('all day', { due_date: '2026-03-05', assignee_id: w.ann.id, props: { Size: 3 } });
    make('no date', { status: 'blocked' });
    make('sooner', { due_date: '2026-03-01', status: 'in_progress', props: { Stage: 'Plan' } });
    const tasks = w.see(w.ann);
    const f = w.fctx(w.ann);
    const sorted = (...rules: Parameters<typeof compareTasks>[2]) => [...tasks].sort((a, b) => compareTasks(a, b, rules, f)).map((t) => t.title);

    expect(sorted({ field: 'due_date', dir: 'asc' })).toEqual(['sooner', 'all day', 'early', 'late', 'no date']);
    expect(sorted({ field: 'due_date', dir: 'desc' })).toEqual(['late', 'early', 'all day', 'sooner', 'no date']);
    expect(sorted({ field: 'title', dir: 'asc' })).toEqual(['all day', 'early', 'late', 'no date', 'sooner']);
    expect(sorted({ field: 'status', dir: 'asc' }).slice(-2)).toEqual(['sooner', 'no date']); // in the order statuses are listed
    expect(sorted({ field: `prop:${size.id}`, dir: 'desc' }, { field: 'title', dir: 'asc' })).toEqual(['early', 'all day', 'late', 'no date', 'sooner']);
    expect(sorted({ field: `prop:${stage.id}`, dir: 'asc' }, { field: 'title', dir: 'desc' })).toEqual(['sooner', 'early', 'late', 'no date', 'all day']);
    expect(sorted({ field: 'assignee', dir: 'asc' }).slice(0, 3)).toEqual(['all day', 'early', 'late']); // by name: Ann, Ben, Cat
    expect(sorted({ field: 'manual', dir: 'asc' })).toEqual(['late', 'early', 'all day', 'no date', 'sooner']);
    expect(sorted({ field: 'manual', dir: 'desc' })).toEqual(['sooner', 'no date', 'all day', 'early', 'late']);
  });
});

// ---------------------------------------------------------------- recurrence

describe('recurrence: the next date', () => {
  const rule = (r: Partial<Recurrence>): Recurrence => ({ freq: 'daily', interval: 1, mode: 'new_task', anchor: 'schedule', ...r });

  it('steps by days, weeks, months and years from the due date', () => {
    expect(nextOccurrence(rule({ freq: 'daily' }), '2026-03-04', '2026-03-04')).toBe('2026-03-05');
    expect(nextOccurrence(rule({ freq: 'daily', interval: 10 }), '2026-03-04', '2026-03-04')).toBe('2026-03-14');
    expect(nextOccurrence(rule({ freq: 'weekly' }), '2026-03-04', '2026-03-04')).toBe('2026-03-11');
    expect(nextOccurrence(rule({ freq: 'weekly', interval: 2 }), '2026-03-04', '2026-03-04')).toBe('2026-03-18');
    expect(nextOccurrence(rule({ freq: 'monthly' }), '2026-03-04', '2026-03-04')).toBe('2026-04-04');
    expect(nextOccurrence(rule({ freq: 'monthly', interval: 3 }), '2026-11-15', '2026-11-15')).toBe('2027-02-15');
    expect(nextOccurrence(rule({ freq: 'yearly' }), '2026-03-04', '2026-03-04')).toBe('2027-03-04');
    expect(nextOccurrence(rule({ freq: 'yearly' }), '2028-02-29', '2028-02-29')).toBe('2029-02-28');
  });

  it('follows chosen weekdays, and skips weeks when the interval is above one', () => {
    const monThu = rule({ freq: 'weekly', weekdays: [1, 4] });
    expect(nextOccurrence(monThu, '2026-03-02', '2026-03-02')).toBe('2026-03-05'); // Monday -> Thursday
    expect(nextOccurrence(monThu, '2026-03-05', '2026-03-05')).toBe('2026-03-09'); // Thursday -> Monday
    const everyOtherWeek = rule({ freq: 'weekly', interval: 2, weekdays: [1, 4] });
    expect(nextOccurrence(everyOtherWeek, '2026-03-02', '2026-03-02')).toBe('2026-03-05'); // same week still counts
    expect(nextOccurrence(everyOtherWeek, '2026-03-05', '2026-03-05')).toBe('2026-03-16'); // then the week after next
  });

  it('follows a chosen day of the month, clamped to short months', () => {
    expect(nextOccurrence(rule({ freq: 'monthly' }), '2026-01-31', '2026-01-31')).toBe('2026-02-28');
    expect(nextOccurrence(rule({ freq: 'monthly', month_day: 'last' }), '2026-01-31', '2026-01-31')).toBe('2026-02-28');
    expect(nextOccurrence(rule({ freq: 'monthly', month_day: 'last' }), '2026-02-28', '2026-02-28')).toBe('2026-03-31');
    expect(nextOccurrence(rule({ freq: 'monthly', month_day: 15 }), '2026-03-15', '2026-03-15')).toBe('2026-04-15');
    expect(nextOccurrence(rule({ freq: 'monthly', month_day: 31 }), '2026-03-31', '2026-03-31')).toBe('2026-04-30');
  });

  it('on schedule, a late completion rolls forward to the next slot that is not in the past', () => {
    // Weekly on Mondays, due the 2nd, closed three weeks late on Tuesday the 24th.
    expect(nextOccurrence(rule({ freq: 'weekly' }), '2026-03-02', '2026-03-24')).toBe('2026-03-30');
    // Closed on a slot day: that day is the next one, not a week later.
    expect(nextOccurrence(rule({ freq: 'weekly' }), '2026-03-02', '2026-03-23')).toBe('2026-03-23');
    expect(nextOccurrence(rule({ freq: 'daily', interval: 3 }), '2026-03-01', '2026-03-10')).toBe('2026-03-10');
    expect(nextOccurrence(rule({ freq: 'daily', interval: 3 }), '2026-03-01', '2026-03-11')).toBe('2026-03-13');
    expect(nextOccurrence(rule({ freq: 'monthly' }), '2026-01-15', '2026-04-20')).toBe('2026-05-15');
    // Closed early: still one step from the due date.
    expect(nextOccurrence(rule({ freq: 'weekly' }), '2026-03-09', '2026-03-04')).toBe('2026-03-16');
  });

  it('from completion, counts from the day the task was closed', () => {
    const done = (r: Partial<Recurrence>) => rule({ anchor: 'completion', ...r });
    expect(nextOccurrence(done({ freq: 'daily', interval: 2 }), '2026-03-01', '2026-03-10')).toBe('2026-03-12');
    expect(nextOccurrence(done({ freq: 'weekly' }), '2026-03-02', '2026-03-24')).toBe('2026-03-31');
    expect(nextOccurrence(done({ freq: 'weekly' }), '2026-03-20', '2026-03-04')).toBe('2026-03-11'); // closed early
  });

  it('from completion, a month or a year later means the same day of the month as the day it was closed', () => {
    const done = (r: Partial<Recurrence>) => rule({ anchor: 'completion', ...r });
    expect(nextOccurrence(done({ freq: 'monthly' }), '2026-01-15', '2026-01-20')).toBe('2026-02-20');
    expect(nextOccurrence(done({ freq: 'monthly', interval: 2 }), '2026-01-05', '2026-03-31')).toBe('2026-05-31');
    expect(nextOccurrence(done({ freq: 'yearly' }), '2026-03-10', '2026-04-22')).toBe('2027-04-22');
    // A day of the month that was asked for by name is still honoured.
    expect(nextOccurrence(done({ freq: 'monthly', month_day: 1 }), '2026-01-15', '2026-01-20')).toBe('2026-02-01');
  });

  it('counts from today when the task has no due date', () => {
    expect(nextOccurrence(rule({ freq: 'weekly' }), null, '2026-03-04')).toBe('2026-03-11');
    expect(nextOccurrence(rule({ freq: 'monthly' }), null, '2026-01-31')).toBe('2026-02-28');
  });

  it('ends after ends_on', () => {
    expect(nextOccurrence(rule({ freq: 'weekly', ends_on: '2026-03-11' }), '2026-03-04', '2026-03-04')).toBe('2026-03-11');
    expect(nextOccurrence(rule({ freq: 'weekly', ends_on: '2026-03-10' }), '2026-03-04', '2026-03-04')).toBeNull();
    expect(nextOccurrence(rule({ freq: 'weekly', ends_on: '2026-03-20' }), '2026-03-02', '2026-03-24')).toBeNull(); // rolled past the end
  });

  it('checks a rule and fills in what was left out', () => {
    expect(validateRecurrence(null)).toBeNull();
    expect(validateRecurrence({ freq: 'weekly' })).toEqual({ freq: 'weekly', interval: 1, mode: 'new_task', anchor: 'schedule' });
    expect(validateRecurrence({ freq: 'weekly', interval: '2', weekdays: [4, 1, 1, 9], mode: 'reset', anchor: 'completion', ends_on: '2026-12-31' }))
      .toEqual({ freq: 'weekly', interval: 2, weekdays: [1, 4], mode: 'reset', anchor: 'completion', ends_on: '2026-12-31' });
    expect(validateRecurrence({ freq: 'monthly', month_day: 'last' })).toMatchObject({ month_day: 'last' });
    expect(validateRecurrence({ freq: 'daily', weekdays: [1], month_day: 3 })).toEqual({ freq: 'daily', interval: 1, mode: 'new_task', anchor: 'schedule' });
    for (const bad of [{ freq: 'hourly' }, { freq: 'daily', interval: 0 }, { freq: 'daily', interval: 400 }, { freq: 'monthly', month_day: 32 }, { freq: 'daily', ends_on: 'never' }, 'weekly']) {
      expect(() => validateRecurrence(bad)).toThrow();
    }
  });

  it('says a rule in words', () => {
    expect(describeRecurrence(rule({ freq: 'weekly', weekdays: [1, 4] }))).toBe('Every week on Mon and Thu');
    expect(describeRecurrence(rule({ freq: 'monthly', interval: 2, month_day: 'last' }))).toBe('Every 2 months on the last day');
    expect(describeRecurrence(rule({ freq: 'monthly', month_day: 22 }))).toBe('Every month on the 22nd');
    expect(describeRecurrence(rule({ freq: 'daily', anchor: 'completion', ends_on: '2026-12-31' }))).toBe('Every day, counted from when it is done, until 2026-12-31');
  });
});

describe('recurrence: closing a repeating task', () => {
  function setUp(recurrence: Partial<Recurrence>, due: ISODate | null = '2026-03-02') {
    const w = world();
    const task = w.add(w.ann, {
      title: 'Weekly review',
      due_date: due,
      assignee_id: w.ben.id,
      notes: 'Agenda',
      recurrence: { freq: 'weekly', interval: 1, mode: 'new_task', anchor: 'schedule', ...recurrence },
      children: [
        { title: 'Gather numbers', due_date: '2026-03-01', status: 'complete', notes: 'Where the numbers live' },
        { title: 'Write summary', due_date: '2026-03-03' },
        { title: 'No date' },
      ],
    });
    const children = () => w.data.tasks.filter((t) => t.parent_id === task.id).sort((a, b) => a.position - b.position);
    return { w, task, children };
  }

  it('new_task mode: the closed task stays as history and a fresh copy carries on', () => {
    const { w, task, children } = setUp({ mode: 'new_task' });
    const fx = newEffects();
    const result = w.patch(w.ann, task.id, { status: 'complete' }, '2026-03-02', fx);

    expect(result.next_due).toBe('2026-03-09');
    const spawned = result.spawned!;
    expect(spawned.id).not.toBe(task.id);
    expect(spawned).toMatchObject({
      title: 'Weekly review',
      status: 'not_started',
      completed_at: null,
      due_date: '2026-03-09',
      occurrence: 2,
      assignee_id: w.ben.id,
      owner_id: w.ann.id,
      parent_id: null,
      recurrence: { freq: 'weekly', interval: 1, mode: 'new_task', anchor: 'schedule' },
    });
    // The one that was closed keeps its place in the series and stops repeating.
    expect(w.stored(task.id)).toMatchObject({ status: 'complete', due_date: '2026-03-02', occurrence: 1, recurrence: null });
    expect(w.stored(task.id).completed_at).not.toBeNull();
    expect(spawned.series_id).toBeTruthy();
    expect(w.stored(task.id).series_id).toBe(spawned.series_id);
    expect(spawned.position).toBeGreaterThan(task.position);

    // Subtasks are copied, reopened, with their dates moved by the same seven days.
    const copies = w.data.tasks.filter((t) => t.parent_id === spawned.id).sort((a, b) => a.position - b.position);
    expect(copies.map((t) => [t.title, t.status, t.due_date])).toEqual([
      ['Gather numbers', 'not_started', '2026-03-08'],
      ['Write summary', 'not_started', '2026-03-10'],
      ['No date', 'not_started', null],
    ]);
    expect(copies.every((t) => t.completed_at === null)).toBe(true);
    // The originals are left exactly as they were.
    expect(children().map((t) => [t.status, t.due_date])).toEqual([['complete', '2026-03-01'], ['not_started', '2026-03-03'], ['not_started', null]]);

    // Notes travel with the copies.
    expect(fx.notesCopies).toContainEqual({ from: task.id, to: spawned.id });
    expect(fx.notesCopies).toContainEqual({ from: children()[0].id, to: copies[0].id });
    expect(fx.events.map((e) => [e.task_id === task.id ? 'old' : 'new', e.type])).toEqual([['old', 'status'], ['old', 'recurred'], ['new', 'created']]);
    expect(fx.touched.has(spawned.id)).toBe(true);
  });

  it('new_task mode: the series keeps counting, and a reopened old occurrence does not start a second line', () => {
    const { w, task } = setUp({ mode: 'new_task' });
    const second = w.patch(w.ann, task.id, { status: 'complete' }, '2026-03-02').spawned!;
    const third = w.patch(w.ann, second.id, { status: 'skipped' }, '2026-03-09').spawned!;
    expect(third).toMatchObject({ due_date: '2026-03-16', occurrence: 3, series_id: second.series_id });

    const count = w.data.tasks.length;
    w.patch(w.ann, task.id, { status: 'in_progress' }, '2026-03-10');
    const again = w.patch(w.ann, task.id, { status: 'complete' }, '2026-03-10');
    expect(again).toMatchObject({ spawned: null, next_due: null });
    expect(w.data.tasks).toHaveLength(count);
  });

  it('reset mode: the same task reopens with the next date, and its subtasks reset with it', () => {
    const { w, task, children } = setUp({ mode: 'reset' });
    const count = w.data.tasks.length;
    const fx = newEffects();
    const result = w.patch(w.ann, task.id, { status: 'complete' }, '2026-03-02', fx);

    expect(result).toMatchObject({ spawned: null, next_due: '2026-03-09' });
    expect(result.task.id).toBe(task.id);
    expect(w.data.tasks).toHaveLength(count);
    expect(w.stored(task.id)).toMatchObject({ status: 'not_started', completed_at: null, due_date: '2026-03-09', occurrence: 2, series_id: null });
    expect(w.stored(task.id).recurrence).toMatchObject({ mode: 'reset' });
    expect(children().map((t) => [t.status, t.due_date, t.completed_at])).toEqual([
      ['not_started', '2026-03-08', null],
      ['not_started', '2026-03-10', null],
      ['not_started', null, null],
    ]);
    expect(fx.events.map((e) => e.type)).toEqual(['status', 'recurred']);
    expect(fx.events[1].data).toMatchObject({ closed_as: 'complete', was_due: '2026-03-02', next_due: '2026-03-09', occurrence: 1 });
    for (const child of children()) expect(fx.touched.has(child.id)).toBe(true);
  });

  it('a late completion rolls the task and its subtasks forward together', () => {
    for (const mode of ['reset', 'new_task'] as const) {
      const { w, task, children } = setUp({ mode });
      // Due Monday the 2nd, closed on Tuesday the 24th: the next Monday that is not in the past is the 30th.
      const result = w.patch(w.ann, task.id, { status: 'complete' }, '2026-03-24');
      expect(result.next_due).toBe('2026-03-30');
      const next = mode === 'reset' ? children() : w.data.tasks.filter((t) => t.parent_id === result.spawned!.id).sort((a, b) => a.position - b.position);
      // 28 days on from the 1st and the 3rd.
      expect(next.map((t) => t.due_date)).toEqual(['2026-03-29', '2026-03-31', null]);
    }
  });

  it('from completion: counts from the day it was closed, in both modes', () => {
    for (const mode of ['reset', 'new_task'] as const) {
      const { w, task } = setUp({ mode, anchor: 'completion', freq: 'daily', interval: 3 });
      const result = w.patch(w.ann, task.id, { status: 'complete' }, '2026-03-10');
      expect(result.next_due).toBe('2026-03-13');
      const next = mode === 'reset' ? w.stored(task.id) : result.spawned!;
      expect(next).toMatchObject({ status: 'not_started', due_date: '2026-03-13' });
    }
  });

  it('skipping moves a repeating task on just as completing does', () => {
    const { w, task } = setUp({ mode: 'reset' });
    const fx = newEffects();
    expect(w.patch(w.ann, task.id, { status: 'skipped' }, '2026-03-02', fx).next_due).toBe('2026-03-09');
    expect(fx.events[1].data).toMatchObject({ closed_as: 'skipped' });
    expect(w.stored(task.id).status).toBe('not_started');
  });

  it('stops at ends_on: the task stays closed and no longer repeats', () => {
    for (const mode of ['reset', 'new_task'] as const) {
      const { w, task } = setUp({ mode, ends_on: '2026-03-08' });
      const count = w.data.tasks.length;
      const result = w.patch(w.ann, task.id, { status: 'complete' }, '2026-03-02');
      expect(result).toMatchObject({ spawned: null, next_due: null });
      expect(w.stored(task.id)).toMatchObject({ status: 'complete', recurrence: null, due_date: '2026-03-02' });
      expect(w.data.tasks).toHaveLength(count);
    }
    // One day later and there is room for one more.
    const { w, task } = setUp({ mode: 'reset', ends_on: '2026-03-09' });
    expect(w.patch(w.ann, task.id, { status: 'complete' }, '2026-03-02').next_due).toBe('2026-03-09');
  });

  it('repeats a task that has no due date, counting from today', () => {
    const { w, task, children } = setUp({ mode: 'reset' }, null);
    expect(w.patch(w.ann, task.id, { status: 'complete' }, '2026-03-04').next_due).toBe('2026-03-11');
    expect(w.stored(task.id).due_date).toBe('2026-03-11');
    // With no date on the parent to measure from, the subtasks keep their own dates.
    expect(children().map((t) => t.due_date)).toEqual(['2026-03-01', '2026-03-03', null]);
  });

  it('does nothing special for a task that does not repeat, or for moving between open statuses', () => {
    const { w, task } = setUp({ mode: 'reset' });
    expect(w.patch(w.ann, task.id, { status: 'in_progress' }, '2026-03-02')).toMatchObject({ spawned: null, next_due: null });
    expect(w.stored(task.id)).toMatchObject({ status: 'in_progress', due_date: '2026-03-02', occurrence: 1 });
    w.patch(w.ann, task.id, { recurrence: null });
    expect(w.patch(w.ann, task.id, { status: 'complete' }, '2026-03-02')).toMatchObject({ spawned: null, next_due: null });
    expect(w.stored(task.id).status).toBe('complete');
    expect(refused(() => w.patch(w.ann, task.id, { recurrence: { freq: 'sometimes' } as never })).code).toBe('invalid');
  });

  it("copies subtasks the closer cannot see, and leaves them as private as they were", () => {
    const w = world();
    const task = w.add(w.ann, { title: 'Shared routine', due_date: '2026-03-02', sharing: { mode: 'workspace' }, recurrence: { freq: 'weekly', interval: 1, mode: 'new_task', anchor: 'schedule' } });
    w.add(w.ann, { title: "Ann's PRIVATE step", parent_id: task.id, sharing: { mode: 'private' } });
    const spawned = w.patch(w.ben, task.id, { status: 'complete' }, '2026-03-02').spawned!;
    const copies = w.data.tasks.filter((t) => t.parent_id === spawned.id);
    expect(copies).toMatchObject([{ title: "Ann's PRIVATE step", owner_id: w.ann.id, sharing: { mode: 'private' } }]);
    expect(JSON.stringify(w.see(w.ben))).not.toContain('PRIVATE');
    expect(w.seen(w.ann, copies[0].id)).toBeDefined();
  });
});
