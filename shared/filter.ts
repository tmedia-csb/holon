// Filtering, sorting and grouping. A view is a saved use of these; the API's task queries use them too.
import type {
  Condition, DatePreset, FieldRef, FilterGroup, ID, ISODate, PropertyDef, SortRule, Status, Task, User, View, ViewConfig,
} from './types';
import { DATE_PRESETS, EMPTY_FILTER, STATUSES, STATUS_LABEL, isClosed, isGroup } from './types';
import { addDays, dateOfInstant, diffDays, presetRange, resolveDateValue, startOfWeek } from './dates';

export interface FilterContext {
  me: ID;
  today: ISODate;
  weekStartsOn: 0 | 1;
  timezone: string;
  properties: Map<ID, PropertyDef>;
  users?: Map<ID, User>;
}

export type FieldKind = 'text' | 'status' | 'date' | 'instant' | 'person' | 'bool' | 'number' | 'select' | 'multi' | 'task' | 'unknown';

export const propIdOf = (field: FieldRef | string): ID | null => (field.startsWith('prop:') ? field.slice(5) : null);
export const propField = (id: ID): FieldRef => `prop:${id}`;

export function fieldKind(field: FieldRef | string, properties: Map<ID, PropertyDef>): FieldKind {
  switch (field) {
    case 'title': return 'text';
    case 'status': return 'status';
    case 'due_date': return 'date';
    case 'created_at': case 'updated_at': case 'completed_at': return 'instant';
    case 'assignee': case 'owner': return 'person';
    case 'recurring': case 'has_children': case 'top_level': case 'shared': case 'has_notes': return 'bool';
    case 'parent': case 'ancestor': return 'task';
  }
  const pid = propIdOf(field);
  const def = pid ? properties.get(pid) : undefined;
  if (!def) return 'unknown';
  switch (def.type) {
    case 'text': case 'url': return 'text';
    case 'number': return 'number';
    case 'select': return 'select';
    case 'multi_select': return 'multi';
    case 'date': return 'date';
    case 'checkbox': return 'bool';
    case 'person': return 'person';
  }
}

export function fieldLabel(field: FieldRef | string, properties: Map<ID, PropertyDef>): string {
  switch (field) {
    case 'title': return 'Title';
    case 'status': return 'Status';
    case 'due_date': return 'Due date';
    case 'assignee': return 'Assignee';
    case 'owner': return 'Created by';
    case 'created_at': return 'Created';
    case 'updated_at': return 'Updated';
    case 'completed_at': return 'Completed';
    case 'recurring': return 'Repeats';
    case 'has_children': return 'Has subtasks';
    case 'top_level': return 'Top level';
    case 'shared': return 'Shared';
    case 'has_notes': return 'Has notes';
    case 'parent': return 'Parent';
    case 'ancestor': return 'Inside';
    case 'manual': return 'Manual order';
  }
  const pid = propIdOf(field);
  return (pid && properties.get(pid)?.name) || 'Removed property';
}

/** The raw value a field holds on a task, in the form the comparisons below expect. */
export function fieldValue(task: Task, field: FieldRef | string, ctx: FilterContext): unknown {
  switch (field) {
    case 'title': return task.title;
    case 'status': return task.status;
    case 'due_date': return task.due_date;
    case 'created_at': return dateOfInstant(task.created_at, ctx.timezone);
    case 'updated_at': return dateOfInstant(task.updated_at, ctx.timezone);
    case 'completed_at': return task.completed_at ? dateOfInstant(task.completed_at, ctx.timezone) : null;
    case 'assignee': return task.assignee_id;
    case 'owner': return task.owner_id;
    case 'recurring': return task.recurrence !== null;
    case 'has_children': return task.child_count > 0;
    case 'top_level': return task.depth === 0;
    case 'shared': return task.effective_sharing.mode !== 'private';
    case 'has_notes': return task.notes_length > 0;
    case 'parent': return task.parent_id;
    case 'ancestor': return task.path.map((p) => p.id);
  }
  const pid = propIdOf(field);
  if (!pid) return undefined;
  const v = task.effective_props[pid];
  return v === undefined ? null : v;
}

const isEmptyValue = (v: unknown) => v === null || v === undefined || v === '' || (Array.isArray(v) && v.length === 0);
const asArray = (v: unknown): unknown[] => (Array.isArray(v) ? v : v === undefined || v === null ? [] : [v]);
const lower = (v: unknown) => String(v ?? '').toLowerCase();

function statusMatches(status: Status, value: unknown): boolean {
  if (value === '@open') return !isClosed(status);
  if (value === '@closed') return isClosed(status);
  return status === value;
}

const personValue = (value: unknown, ctx: FilterContext) => (value === '@me' ? ctx.me : value === '@none' ? null : value);

export function matchesCondition(task: Task, cond: Condition, ctx: FilterContext): boolean {
  const kind = fieldKind(cond.field, ctx.properties);
  // A condition on a property that no longer exists is ignored, so a deleted property cannot blank a view.
  if (kind === 'unknown') return true;
  const v = fieldValue(task, cond.field, ctx);
  const { op, value } = cond;

  if (op === 'is_empty') return kind === 'bool' ? v !== true : isEmptyValue(v);
  if (op === 'is_not_empty') return kind === 'bool' ? v === true : !isEmptyValue(v);

  switch (kind) {
    case 'text': {
      const s = lower(v);
      const q = lower(value);
      if (op === 'is') return s === q;
      if (op === 'is_not') return s !== q;
      if (op === 'contains') return q === '' || s.includes(q);
      if (op === 'not_contains') return q === '' || !s.includes(q);
      return true;
    }
    case 'status': {
      const s = v as Status;
      if (op === 'is') return statusMatches(s, value);
      if (op === 'is_not') return !statusMatches(s, value);
      if (op === 'in') return asArray(value).some((x) => statusMatches(s, x));
      if (op === 'not_in') return !asArray(value).some((x) => statusMatches(s, x));
      return true;
    }
    case 'date':
    case 'instant': {
      const d = v as ISODate | null;
      if (op === 'within') {
        if (!DATE_PRESETS.includes(value as DatePreset)) return true;
        if (!d) return false;
        if (value === 'overdue' && cond.field === 'due_date' && isClosed(task.status)) return false;
        const { from, to } = presetRange(value as DatePreset, ctx.today, ctx.weekStartsOn);
        return (from === null || d >= from) && (to === null || d <= to);
      }
      const target = resolveDateValue(value, ctx.today);
      if (!target) return true;
      if (op === 'is') return d === target;
      if (op === 'is_not') return d !== target;
      if (!d) return false;
      if (op === 'before') return d < target;
      if (op === 'after') return d > target;
      if (op === 'on_or_before') return d <= target;
      if (op === 'on_or_after') return d >= target;
      return true;
    }
    case 'person': {
      const p = (v as ID | null) ?? null;
      if (op === 'is') return p === (personValue(value, ctx) ?? null);
      if (op === 'is_not') return p !== (personValue(value, ctx) ?? null);
      const list = asArray(value).map((x) => personValue(x, ctx) ?? null);
      if (op === 'in') return list.includes(p);
      if (op === 'not_in') return !list.includes(p);
      return true;
    }
    case 'bool': {
      const b = v === true;
      if (op === 'is_true') return b;
      if (op === 'is_false') return !b;
      if (op === 'is') return b === (value === true || value === 'true');
      if (op === 'is_not') return b !== (value === true || value === 'true');
      return true;
    }
    case 'number': {
      if (isEmptyValue(v)) return op === 'is_not';
      const n = Number(v);
      const t = Number(value);
      if (Number.isNaN(t)) return true;
      if (op === 'is') return n === t;
      if (op === 'is_not') return n !== t;
      if (op === 'gt') return n > t;
      if (op === 'gte') return n >= t;
      if (op === 'lt') return n < t;
      if (op === 'lte') return n <= t;
      return true;
    }
    case 'select': {
      const s = (v as string | null) ?? null;
      if (op === 'is') return s === (value ?? null);
      if (op === 'is_not') return s !== (value ?? null);
      if (op === 'in') return asArray(value).includes(s);
      if (op === 'not_in') return !asArray(value).includes(s);
      return true;
    }
    case 'multi': {
      const have = asArray(v);
      const want = asArray(value);
      if (op === 'contains' || op === 'in' || op === 'is') return want.some((x) => have.includes(x));
      if (op === 'contains_all') return want.every((x) => have.includes(x));
      if (op === 'not_contains' || op === 'not_in' || op === 'is_not') return !want.some((x) => have.includes(x));
      return true;
    }
    case 'task': {
      if (cond.field === 'ancestor') {
        const ids = v as ID[];
        if (op === 'is' || op === 'in') return asArray(value).some((x) => ids.includes(x as ID));
        if (op === 'is_not' || op === 'not_in') return !asArray(value).some((x) => ids.includes(x as ID));
        return true;
      }
      if (op === 'is') return v === (value ?? null);
      if (op === 'is_not') return v !== (value ?? null);
      if (op === 'in') return asArray(value).includes(v);
      if (op === 'not_in') return !asArray(value).includes(v);
      return true;
    }
  }
  return true;
}

export function matchesFilter(task: Task, filter: FilterGroup | null | undefined, ctx: FilterContext): boolean {
  if (!filter || filter.conditions.length === 0) return true;
  const test = (c: Condition | FilterGroup) => (isGroup(c) ? matchesFilter(task, c, ctx) : matchesCondition(task, c, ctx));
  return filter.combinator === 'or' ? filter.conditions.some(test) : filter.conditions.every(test);
}

export function filterMentions(filter: FilterGroup | null | undefined, fields: string[]): boolean {
  if (!filter) return false;
  return filter.conditions.some((c) => (isGroup(c) ? filterMentions(c, fields) : fields.includes(c.field)));
}

export const andFilters = (...filters: (FilterGroup | null | undefined)[]): FilterGroup => {
  const real = filters.filter((f): f is FilterGroup => !!f && f.conditions.length > 0);
  if (real.length === 0) return EMPTY_FILTER;
  if (real.length === 1) return real[0];
  return { combinator: 'and', conditions: real };
};

/**
 * Several filters joined with "and" into one flat group a person can edit: the conditions of each "all of"
 * filter (or a filter with one condition) are listed directly, and an "any of" filter stays a group of its own.
 * A nested view uses it to take its own copy of the filters it inherits.
 */
export function mergeFilters(...filters: (FilterGroup | null | undefined)[]): FilterGroup {
  const conditions: (Condition | FilterGroup)[] = [];
  for (const f of filters) {
    if (!f || f.conditions.length === 0) continue;
    if (f.combinator === 'and' || f.conditions.length === 1) conditions.push(...f.conditions);
    else conditions.push(f);
  }
  return { combinator: 'and', conditions };
}

/** A view's own filter, narrowed by each ancestor view's filter when it inherits. */
export function resolveViewFilter(view: View & { base_filter?: FilterGroup }, views: View[]): FilterGroup {
  const byId = new Map(views.map((v) => [v.id, v]));
  const chain: FilterGroup[] = [view.config.filter];
  let cur: (View & { base_filter?: FilterGroup }) | undefined = view;
  const seen = new Set<ID>([view.id]);
  while (cur && cur.config.inherit_parent_filter) {
    const parent: View | undefined = cur.parent_id ? byId.get(cur.parent_id) : undefined;
    if (!parent || seen.has(parent.id)) {
      if (cur.base_filter) chain.unshift(cur.base_filter);
      break;
    }
    chain.unshift(parent.config.filter);
    seen.add(parent.id);
    cur = parent;
  }
  return andFilters(...chain);
}

export interface ViewResult {
  /** Tasks the filter selects. */
  matched: Set<ID>;
  /** In tree mode: ancestors of matches that are not matches themselves, shown for context. */
  context: Set<ID>;
}

export function evaluateView(tasks: Task[], config: Pick<ViewConfig, 'show_closed' | 'hierarchy'>, filter: FilterGroup, ctx: FilterContext): ViewResult {
  // Asking for a status or a completion date overrides "hide closed".
  const showClosed = config.show_closed || filterMentions(filter, ['status', 'completed_at']);
  const matched = new Set<ID>();
  for (const t of tasks) {
    if (!showClosed && isClosed(t.status)) continue;
    if (matchesFilter(t, filter, ctx)) matched.add(t.id);
  }
  const context = new Set<ID>();
  if (config.hierarchy === 'tree') {
    for (const t of tasks) {
      if (!matched.has(t.id)) continue;
      for (const p of t.path) if (!matched.has(p.id)) context.add(p.id);
    }
  }
  return { matched, context };
}

// ---------------------------------------------------------------- sorting

function sortKey(task: Task, field: string, ctx: FilterContext): string | number | null {
  const kind = fieldKind(field, ctx.properties);
  const v = fieldValue(task, field, ctx);
  if (isEmptyValue(v) && kind !== 'bool') return null;
  switch (kind) {
    case 'status': return STATUSES.indexOf(v as Status);
    case 'person': return lower(ctx.users?.get(v as ID)?.name ?? v);
    case 'bool': return v === true ? 0 : 1;
    case 'number': return Number(v);
    case 'select': {
      const def = ctx.properties.get(propIdOf(field)!);
      const i = def?.options.findIndex((o) => o.id === v) ?? -1;
      return i < 0 ? null : i;
    }
    case 'multi': {
      const def = ctx.properties.get(propIdOf(field)!);
      const idx = asArray(v).map((x) => def?.options.findIndex((o) => o.id === x) ?? -1).filter((i) => i >= 0);
      return idx.length ? Math.min(...idx) : null;
    }
    case 'date': case 'instant': return field === 'due_date' && task.due_time ? `${v}T${task.due_time}` : String(v);
    default: return lower(v);
  }
}

export function compareTasks(a: Task, b: Task, rules: SortRule[], ctx: FilterContext): number {
  for (const rule of rules) {
    if (rule.field === 'manual') {
      const d = a.position - b.position;
      if (d !== 0) return rule.dir === 'desc' ? -d : d;
      continue;
    }
    const ka = sortKey(a, rule.field, ctx);
    const kb = sortKey(b, rule.field, ctx);
    if (ka === kb) continue;
    if (ka === null) return 1; // empty values last, whichever direction
    if (kb === null) return -1;
    const d = typeof ka === 'number' && typeof kb === 'number' ? ka - kb : String(ka).localeCompare(String(kb));
    if (d !== 0) return rule.dir === 'desc' ? -d : d;
  }
  return a.position - b.position || a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id);
}

// ---------------------------------------------------------------- grouping

export interface GroupInfo {
  key: string;
  label: string;
  color?: string;
  /** The value to give a task dropped into this group, when the group stands for one settable value. */
  value?: unknown;
  order: number;
}

export const NO_GROUP = '__none';

const DUE_BUCKETS: { key: string; label: string }[] = [
  { key: 'overdue', label: 'Overdue' },
  { key: 'today', label: 'Today' },
  { key: 'tomorrow', label: 'Tomorrow' },
  { key: 'this_week', label: 'This week' },
  { key: 'next_week', label: 'Next week' },
  { key: 'later', label: 'Later' },
  { key: NO_GROUP, label: 'No date' },
];

function dateBucket(d: ISODate | null, ctx: FilterContext): string {
  if (!d) return NO_GROUP;
  const diff = diffDays(d, ctx.today);
  if (diff < 0) return 'overdue';
  if (diff === 0) return 'today';
  if (diff === 1) return 'tomorrow';
  const endThisWeek = addDays(startOfWeek(ctx.today, ctx.weekStartsOn), 6);
  if (d <= endThisWeek) return 'this_week';
  if (d <= addDays(endThisWeek, 7)) return 'next_week';
  return 'later';
}

const STATUS_COLOR: Record<Status, string> = {
  not_started: 'gray', in_progress: 'blue', blocked: 'red', needs_review: 'amber', complete: 'green', skipped: 'gray',
};

/** The groups a task belongs to for a field. A multi-select task can sit in several. */
export function groupKeysOf(task: Task, field: FieldRef | string, ctx: FilterContext): string[] {
  const kind = fieldKind(field, ctx.properties);
  const v = fieldValue(task, field, ctx);
  switch (kind) {
    case 'date': case 'instant': return [dateBucket(v as ISODate | null, ctx)];
    case 'bool': return [v === true ? 'yes' : 'no'];
    case 'multi': { const a = asArray(v).map(String); return a.length ? a : [NO_GROUP]; }
    case 'task': return [typeof v === 'string' ? v : NO_GROUP];
    default: return [isEmptyValue(v) ? NO_GROUP : String(v)];
  }
}

/** Every group a field can produce, in display order. Groups that exist only as values on tasks are added by the caller's keys. */
export function groupsFor(field: FieldRef | string, ctx: FilterContext, presentKeys: Iterable<string> = []): GroupInfo[] {
  const kind = fieldKind(field, ctx.properties);
  const out: GroupInfo[] = [];
  const present = new Set(presentKeys);
  const none = (label: string): GroupInfo => ({ key: NO_GROUP, label, value: null, order: 1e9 });
  switch (kind) {
    case 'status':
      STATUSES.forEach((s, i) => out.push({ key: s, label: STATUS_LABEL[s], color: STATUS_COLOR[s], value: s, order: i }));
      return out;
    case 'date': case 'instant':
      DUE_BUCKETS.forEach((b, i) => out.push({ key: b.key, label: b.label, order: i, color: b.key === 'overdue' ? 'red' : undefined }));
      return out;
    case 'bool':
      return [{ key: 'yes', label: 'Yes', value: true, order: 0 }, { key: 'no', label: 'No', value: false, order: 1 }];
    case 'select': case 'multi': {
      const def = ctx.properties.get(propIdOf(field)!);
      def?.options.forEach((o, i) => out.push({ key: o.id, label: o.label, color: o.color, value: o.id, order: i }));
      out.push(none(`No ${def?.name.toLowerCase() ?? 'value'}`));
      return out;
    }
    case 'person': {
      const users = [...(ctx.users?.values() ?? [])].sort((a, b) => (a.id === ctx.me ? -1 : b.id === ctx.me ? 1 : a.name.localeCompare(b.name)));
      users.forEach((u, i) => out.push({ key: u.id, label: u.id === ctx.me ? `${u.name} (you)` : u.name, value: u.id, order: i }));
      out.push(none(field === 'assignee' ? 'Unassigned' : 'Nobody'));
      return out;
    }
    default: {
      const keys = [...present].filter((k) => k !== NO_GROUP).sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
      keys.forEach((k, i) => out.push({ key: k, label: k, value: kind === 'number' ? Number(k) : k, order: i }));
      out.push(none('Empty'));
      return out;
    }
  }
}

/** Fields that make sense to group by. */
export function groupableFields(properties: PropertyDef[]): FieldRef[] {
  const out: FieldRef[] = ['status', 'assignee', 'due_date'];
  for (const p of properties) if (['select', 'multi_select', 'person', 'checkbox'].includes(p.type)) out.push(propField(p.id));
  return out;
}

export const DEFAULT_VIEW_CONFIG: ViewConfig = {
  layout: 'list',
  filter: EMPTY_FILTER,
  inherit_parent_filter: true,
  group_by: null,
  sort: [{ field: 'manual', dir: 'asc' }],
  show_closed: false,
  hierarchy: 'tree',
  visible_fields: ['assignee', 'due_date'],
};
