// Every change to a workspace goes through one of these functions.
// They are pure: they take the workspace's data, change it in place, and record side effects in `fx`.
// The server runs them on the stored data. The browser runs the same ones on its copy, so the screen
// can update at once and then agree with the server.
import type {
  EventType, FilterGroup, ID, ISODate, ISODateTime, PropOption, PropType, PropValue, PropValues, PropertyDef,
  Recurrence, Role, Sharing, Status, StoredTask, TaskInput, Template, TemplateDefaults, User, View, ViewConfig,
  Workspace, WorkspaceData, OptionColor,
} from './types';
import {
  MAX_NOTES, MAX_TASK_DEPTH, MAX_TEMPLATE_DEPTH, MAX_TITLE, MAX_VIEW_DEPTH, NOTES_EXCERPT, OPTION_COLORS, PROP_TYPES,
  STATUSES, isClosed,
} from './types';
import { byPosition, computeTree, descendantsOf, indexTasks, positionAmong, respaceIfCrowded, subtreeHeight, type TreeOptions } from './tree';
import { nextOccurrence, validateRecurrence } from './recurrence';
import { addDays, diffDays, isISODate, isTime } from './dates';
import { isId, type IdPrefix } from './ids';
import { DEFAULT_VIEW_CONFIG, andFilters } from './filter';

// ---------------------------------------------------------------- plumbing

export type OpErrorCode = 'not_found' | 'forbidden' | 'invalid' | 'conflict';

export class OpError extends Error {
  code: OpErrorCode;
  constructor(code: OpErrorCode, message: string) {
    super(message);
    this.code = code;
    this.name = 'OpError';
  }
  get status(): number {
    return { not_found: 404, forbidden: 403, invalid: 422, conflict: 409 }[this.code];
  }
}

const fail = (code: OpErrorCode, message: string): never => {
  throw new OpError(code, message);
};

export interface OpContext {
  actor: User;
  role: Role;
  workspace: Workspace;
  /** Every user in the workspace, agents included. */
  users: User[];
  now: ISODateTime;
  today: ISODate;
  newId: (prefix: IdPrefix) => ID;
}

export interface NewEvent {
  task_id: ID;
  type: EventType;
  body?: string;
  data?: Record<string, unknown>;
}

export interface Effects {
  /** Tasks created or changed. */
  touched: Set<ID>;
  /** Tasks removed for good. */
  removed: Set<ID>;
  events: NewEvent[];
  notesWrites: { task_id: ID; text: string }[];
  notesCopies: { from: ID; to: ID }[];
}

export const newEffects = (): Effects => ({ touched: new Set(), removed: new Set(), events: [], notesWrites: [], notesCopies: [] });

const memberIds = (ctx: OpContext) => ctx.workspace.members.map((m) => m.user_id);
export const humanMemberIds = (workspace: Workspace, users: User[]): ID[] => {
  const kinds = new Map(users.map((u) => [u.id, u.kind]));
  return workspace.members.map((m) => m.user_id).filter((id) => kinds.get(id) === 'human');
};

function scope(data: WorkspaceData, ctx: OpContext) {
  const active = data.tasks.filter((t) => !t.deleted_at) as TaskInput[];
  const index = indexTasks(active);
  const computed = computeTree(active, { humanMemberIds: humanMemberIds(ctx.workspace, ctx.users) });
  const canSee = (id: ID) => computed.get(id)?.audience.includes(ctx.actor.id) ?? false;
  const get = (id: ID): TaskInput => {
    const t = index.byId.get(id);
    if (!t || !canSee(id)) fail('not_found', `There is no task ${id}.`);
    return t!;
  };
  const isAdmin = (t: StoredTask) => t.owner_id === ctx.actor.id || ctx.role === 'owner';
  return { active, index, computed, canSee, get, isAdmin };
}

/** Accepts a user id, '@me' or 'me', an email address or an exact name ("Claude"). */
export function resolveUser(ctx: OpContext, ref: unknown): ID | null {
  if (ref === null || ref === undefined || ref === '' || ref === '@none') return null;
  if (ref === '@me' || ref === 'me') return ctx.actor.id;
  const s = String(ref).trim();
  const members = new Set(memberIds(ctx));
  const candidates = ctx.users.filter((u) => members.has(u.id));
  const hit =
    candidates.find((u) => u.id === s) ??
    candidates.find((u) => u.email && u.email.toLowerCase() === s.toLowerCase()) ??
    candidates.find((u) => u.name.toLowerCase() === s.toLowerCase());
  if (!hit) fail('invalid', `"${s}" is not a member of this workspace.`);
  return hit!.id;
}

function cleanSharing(ctx: OpContext, input: unknown): Sharing | null {
  if (input === null || input === undefined) return null;
  const s = input as any;
  if (s.mode === 'private') return { mode: 'private' };
  if (s.mode === 'workspace') return { mode: 'workspace' };
  if (s.mode === 'users') {
    const ids = [...new Set((Array.isArray(s.user_ids) ? s.user_ids : []).map((u: unknown) => resolveUser(ctx, u)).filter(Boolean))] as ID[];
    return ids.length ? { mode: 'users', user_ids: ids } : { mode: 'private' };
  }
  return fail('invalid', 'sharing.mode must be "private", "users" or "workspace".');
}

function cleanTitle(input: unknown): string {
  const title = String(input ?? '').replace(/\s+/g, ' ').trim();
  if (title.length > MAX_TITLE) fail('invalid', `A title can be at most ${MAX_TITLE} characters.`);
  return title;
}

function cleanStatus(input: unknown): Status {
  if (!STATUSES.includes(input as Status)) fail('invalid', `status must be one of: ${STATUSES.join(', ')}.`);
  return input as Status;
}

function cleanDate(input: unknown, what: string): ISODate | null {
  if (input === null || input === undefined || input === '') return null;
  if (!isISODate(input)) fail('invalid', `${what} must be a date in the form YYYY-MM-DD.`);
  return input as ISODate;
}

function cleanTime(input: unknown): string | null {
  if (input === null || input === undefined || input === '') return null;
  if (!isTime(input)) fail('invalid', 'due_time must be a 24-hour time in the form HH:MM.');
  return input as string;
}

function cleanRecurrence(input: unknown): Recurrence | null {
  try {
    return validateRecurrence(input);
  } catch (e) {
    return fail('invalid', (e as Error).message);
  }
}

/** Plain-text opening of the notes, for list previews and search. */
export function notesExcerpt(markdown: string): string {
  return markdown
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/\[([^\]]+)\]\(([^)]+)\)/g, '$1')
    .replace(/^[#>\-*+\s]+/gm, '')
    .replace(/[*_`~]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, NOTES_EXCERPT);
}

// ---------------------------------------------------------------- property values

function findProperty(data: WorkspaceData, ref: string): PropertyDef | undefined {
  return data.properties.find((p) => p.id === ref) ?? data.properties.find((p) => p.name.toLowerCase() === ref.trim().toLowerCase());
}

function optionId(def: PropertyDef, ref: unknown): ID {
  const s = String(ref).trim();
  const hit = def.options.find((o) => o.id === s) ?? def.options.find((o) => o.label.toLowerCase() === s.toLowerCase());
  if (!hit) fail('invalid', `"${s}" is not an option of "${def.name}". Options: ${def.options.map((o) => o.label).join(', ') || 'none yet'}.`);
  return hit!.id;
}

export function normalizePropValue(def: PropertyDef, value: unknown, ctx: OpContext): PropValue {
  if (value === null || value === undefined) return null;
  switch (def.type) {
    case 'text': {
      const s = String(value);
      return s.length > 4000 ? fail('invalid', `"${def.name}" can hold at most 4,000 characters.`) : s;
    }
    case 'url': {
      const s = String(value).trim();
      if (!s) return null;
      // A link is something a person will click, possibly on a task someone else shared with them.
      // Only ordinary web, email and phone links are kept; anything that could run code is refused.
      if (/^\s*(javascript|data|vbscript|file|blob)\s*:/i.test(s)) return fail('invalid', `"${def.name}" takes a web address, an email link or a phone link.`);
      return /^(https?:\/\/|mailto:|tel:)/i.test(s) ? s : `https://${s}`;
    }
    case 'number': {
      // An emptied number box means "no value". Number('') would quietly turn it into 0.
      if (typeof value === 'string' && value.trim() === '') return null;
      const n = typeof value === 'number' ? value : Number(String(value).replace(/,/g, ''));
      return Number.isFinite(n) ? n : fail('invalid', `"${def.name}" needs a number.`);
    }
    case 'select':
      return value === '' ? null : optionId(def, value);
    case 'multi_select': {
      const list = Array.isArray(value) ? value : String(value).split(',').map((s) => s.trim()).filter(Boolean);
      return [...new Set(list.map((v) => optionId(def, v)))];
    }
    case 'date':
      return cleanDate(value, `"${def.name}"`);
    case 'checkbox':
      return value === true || value === 'true' || value === 1 || value === 'yes';
    case 'person':
      return resolveUser(ctx, value);
  }
}

/** Keys may be property ids or property names. */
export function normalizeProps(data: WorkspaceData, ctx: OpContext, input: unknown): PropValues {
  const out: PropValues = {};
  if (!input || typeof input !== 'object') return out;
  for (const [key, value] of Object.entries(input as Record<string, unknown>)) {
    const def = findProperty(data, key);
    if (!def) fail('invalid', `There is no property "${key}".`);
    out[def!.id] = normalizePropValue(def!, value, ctx);
  }
  return out;
}

const keepKnownProps = (data: WorkspaceData, props: PropValues): PropValues => {
  const known = new Set(data.properties.map((p) => p.id));
  return Object.fromEntries(Object.entries(props).filter(([k]) => known.has(k)));
};

// ---------------------------------------------------------------- tasks: create

export interface CreateTaskInput {
  /** Optional client-chosen id, so a screen can show the task before the server answers. */
  id?: ID;
  title?: string;
  parent_id?: ID | null;
  before_id?: ID | null;
  after_id?: ID | null;
  first?: boolean;
  status?: Status;
  due_date?: ISODate | null;
  due_time?: string | null;
  assignee_id?: ID | string | null;
  sharing?: Sharing | null;
  props?: Record<string, unknown>;
  recurrence?: Recurrence | null;
  template_id?: ID | null;
  notes?: string;
  children?: CreateTaskInput[];
  sample?: boolean;
}

function buildTask(data: WorkspaceData, ctx: OpContext, fx: Effects, input: CreateTaskInput, parentId: ID | null, depth: number, position: number): StoredTask {
  if (depth > MAX_TASK_DEPTH) fail('invalid', `Tasks nest at most ${MAX_TASK_DEPTH} levels deep.`);

  const tpl = input.template_id
    ? data.templates.find((t) => t.id === input.template_id && t.kind === 'template' && (t.shared || t.owner_id === ctx.actor.id))
    : undefined;
  if (input.template_id && !tpl) fail('not_found', 'That template does not exist.');
  const d: TemplateDefaults = tpl?.defaults ?? {};

  const title = cleanTitle(input.title) || cleanTitle(d.title);
  if (!title) fail('invalid', 'A task needs a title.');

  const status = input.status !== undefined ? cleanStatus(input.status) : (d.status ?? 'not_started');
  const due_date =
    input.due_date !== undefined ? cleanDate(input.due_date, 'due_date')
    : typeof d.due_in_days === 'number' ? addDays(ctx.today, d.due_in_days)
    : null;
  const notes = input.notes ?? d.notes ?? '';
  if (notes.length > MAX_NOTES) fail('invalid', 'Those notes are too long.');

  let id = input.id;
  if (!id || !isId(id, 't') || data.tasks.some((t) => t.id === id)) id = ctx.newId('t');

  const task: StoredTask = {
    id,
    workspace_id: ctx.workspace.id,
    parent_id: parentId,
    position,
    title,
    status,
    due_date,
    due_time: due_date ? cleanTime(input.due_time) : null,
    assignee_id: input.assignee_id !== undefined ? resolveUser(ctx, input.assignee_id) : resolveUserQuiet(ctx, d.assignee_id),
    owner_id: ctx.actor.id,
    sharing: input.sharing !== undefined ? cleanSharing(ctx, input.sharing) : cleanSharing(ctx, d.sharing ?? null),
    props: { ...keepKnownProps(data, tpl?.props ?? {}), ...normalizeProps(data, ctx, input.props) },
    recurrence: input.recurrence !== undefined ? cleanRecurrence(input.recurrence) : cleanRecurrence(d.recurrence ?? null),
    series_id: null,
    occurrence: 1,
    template_id: tpl?.id ?? null,
    notes_excerpt: notesExcerpt(notes),
    notes_length: notes.length,
    comment_count: 0,
    created_at: ctx.now,
    updated_at: ctx.now,
    completed_at: isClosed(status) ? ctx.now : null,
    calendar_sent_at: null,
    sample: input.sample === true,
    deleted_at: null,
  };
  data.tasks.push(task);
  fx.touched.add(task.id);
  fx.events.push({ task_id: task.id, type: 'created', data: tpl ? { template: tpl.name } : {} });
  if (notes) fx.notesWrites.push({ task_id: task.id, text: notes });

  (input.children ?? []).forEach((child, i) => buildTask(data, ctx, fx, child, task.id, depth + 1, (i + 1) * 1024));
  return task;
}

function resolveUserQuiet(ctx: OpContext, ref: unknown): ID | null {
  try {
    return resolveUser(ctx, ref);
  } catch {
    return null; // a template naming someone who has left should not stop a task being made
  }
}

const siblingsOf = (data: WorkspaceData, parentId: ID | null, exceptId?: ID) =>
  data.tasks.filter((t) => !t.deleted_at && t.parent_id === parentId && t.id !== exceptId).sort(byPosition);

export function createTask(data: WorkspaceData, ctx: OpContext, fx: Effects, input: CreateTaskInput): StoredTask {
  const s = scope(data, ctx);
  let parentId: ID | null = null;
  let depth = 0;
  if (input.parent_id) {
    const parent = s.get(input.parent_id);
    parentId = parent.id;
    depth = s.computed.get(parent.id)!.depth + 1;
  }
  const siblings = siblingsOf(data, parentId);
  const position = positionAmong(siblings, { before_id: input.before_id, after_id: input.after_id, first: input.first });
  const task = buildTask(data, ctx, fx, input, parentId, depth, position);
  if (respaceIfCrowded(siblingsOf(data, parentId))) siblingsOf(data, parentId).forEach((t) => fx.touched.add(t.id));
  return task;
}

// ---------------------------------------------------------------- tasks: update

export interface UpdateTaskInput {
  title?: string;
  status?: Status;
  due_date?: ISODate | null;
  due_time?: string | null;
  assignee_id?: ID | string | null;
  sharing?: Sharing | null;
  /** Sets own values. A null value means "explicitly empty here". */
  props?: Record<string, unknown>;
  /** Removes own values, so the parent's value shows through again. Ids or names. */
  props_unset?: string[];
  recurrence?: Recurrence | null;
  notes?: string;
  calendar_sent?: boolean;
}

export interface UpdateResult {
  task: StoredTask;
  /** For a repeating task closed in 'new_task' mode: the next occurrence. */
  spawned: StoredTask | null;
  /** For a repeating task: the next due date, or null when the series ended. */
  next_due: ISODate | null;
}

export function updateTask(data: WorkspaceData, ctx: OpContext, fx: Effects, id: ID, patch: UpdateTaskInput): UpdateResult {
  const s = scope(data, ctx);
  const task = s.get(id);
  let spawned: StoredTask | null = null;
  let next_due: ISODate | null = null;
  let changed = false;

  if (patch.title !== undefined) {
    const title = cleanTitle(patch.title);
    if (!title) fail('invalid', 'A task needs a title.');
    if (title !== task.title) {
      fx.events.push({ task_id: id, type: 'renamed', data: { from: task.title, to: title } });
      task.title = title;
      changed = true;
    }
  }

  if (patch.due_date !== undefined) {
    const due = cleanDate(patch.due_date, 'due_date');
    if (due !== task.due_date) {
      fx.events.push({ task_id: id, type: 'due', data: { from: task.due_date, to: due } });
      task.due_date = due;
      if (!due) task.due_time = null;
      changed = true;
    }
  }
  if (patch.due_time !== undefined) {
    const time = task.due_date ? cleanTime(patch.due_time) : null;
    if (time !== task.due_time) {
      task.due_time = time;
      changed = true;
    }
  }

  if (patch.assignee_id !== undefined) {
    const assignee = resolveUser(ctx, patch.assignee_id);
    if (assignee !== task.assignee_id) {
      fx.events.push({ task_id: id, type: 'assigned', data: { from: task.assignee_id, to: assignee } });
      task.assignee_id = assignee;
      changed = true;
    }
  }

  if (patch.sharing !== undefined) {
    if (!s.isAdmin(task)) fail('forbidden', 'Only the person who created a task can change who it is shared with.');
    const sharing = cleanSharing(ctx, patch.sharing);
    if (JSON.stringify(sharing) !== JSON.stringify(task.sharing)) {
      fx.events.push({ task_id: id, type: 'shared', data: { to: sharing } });
      task.sharing = sharing;
      changed = true;
      for (const d of descendantsOf(s.index, id)) fx.touched.add(d.id);
    }
  }

  if (patch.props !== undefined || patch.props_unset !== undefined) {
    const before = JSON.stringify(task.props);
    const next: PropValues = { ...task.props, ...normalizeProps(data, ctx, patch.props) };
    for (const ref of patch.props_unset ?? []) {
      const def = findProperty(data, String(ref));
      if (def) delete next[def.id];
    }
    if (JSON.stringify(next) !== before) {
      const keys = [...new Set([...Object.keys(task.props), ...Object.keys(next)])].filter((k) => JSON.stringify(task.props[k]) !== JSON.stringify(next[k]));
      fx.events.push({ task_id: id, type: 'props', data: { properties: keys } });
      task.props = next;
      changed = true;
      for (const d of descendantsOf(s.index, id)) fx.touched.add(d.id);
    }
  }

  if (patch.recurrence !== undefined) {
    const rec = cleanRecurrence(patch.recurrence);
    if (JSON.stringify(rec) !== JSON.stringify(task.recurrence)) {
      task.recurrence = rec;
      changed = true;
    }
  }

  if (patch.notes !== undefined) {
    if (patch.notes.length > MAX_NOTES) fail('invalid', 'Those notes are too long.');
    fx.notesWrites.push({ task_id: id, text: patch.notes });
    const excerpt = notesExcerpt(patch.notes);
    if (excerpt !== task.notes_excerpt || patch.notes.length !== task.notes_length) {
      task.notes_excerpt = excerpt;
      task.notes_length = patch.notes.length;
      changed = true;
    }
  }

  if (patch.calendar_sent) {
    task.calendar_sent_at = ctx.now;
    fx.events.push({ task_id: id, type: 'calendar', data: {} });
    changed = true;
  }

  if (patch.status !== undefined) {
    const status = cleanStatus(patch.status);
    if (status !== task.status) {
      const wasClosed = isClosed(task.status);
      fx.events.push({ task_id: id, type: 'status', data: { from: task.status, to: status } });
      task.status = status;
      changed = true;
      if (isClosed(status)) {
        task.completed_at = ctx.now;
        if (!wasClosed && task.recurrence) {
          const r = recur(data, ctx, fx, task, status);
          spawned = r.spawned;
          next_due = r.next_due;
        }
      } else {
        task.completed_at = null;
      }
    }
  }

  if (changed) {
    task.updated_at = ctx.now;
    fx.touched.add(id);
  }
  return { task, spawned, next_due };
}

// ---------------------------------------------------------------- tasks: recurrence, copies

interface CloneOptions {
  rootOverrides: Partial<StoredTask>;
  each: (original: StoredTask) => Partial<StoredTask>;
  include: (t: StoredTask) => boolean;
  withSubtasks: boolean;
}

function cloneSubtree(data: WorkspaceData, ctx: OpContext, fx: Effects, root: StoredTask, opts: CloneOptions): StoredTask {
  const index = indexTasks(data.tasks.filter((t) => !t.deleted_at));
  const originals = [root, ...(opts.withSubtasks ? descendantsOf(index, root.id).filter(opts.include) : [])];
  const idMap = new Map<ID, ID>();
  for (const o of originals) idMap.set(o.id, ctx.newId('t'));
  let copyOfRoot: StoredTask | null = null;
  for (const o of originals) {
    const isRoot = o.id === root.id;
    const parent = isRoot ? root.parent_id : idMap.get(o.parent_id ?? '') ?? null;
    if (!isRoot && !parent) {
      // Its parent was not copied, so neither is it. Forget its id too, or its own subtasks would be
      // copied pointing at a parent that was never made.
      idMap.delete(o.id);
      continue;
    }
    const copy: StoredTask = {
      ...o,
      id: idMap.get(o.id)!,
      parent_id: parent,
      props: { ...o.props },
      sharing: o.sharing ? (JSON.parse(JSON.stringify(o.sharing)) as Sharing) : null,
      recurrence: o.recurrence ? { ...o.recurrence } : null,
      comment_count: 0,
      calendar_sent_at: null,
      created_at: ctx.now,
      updated_at: ctx.now,
      sample: false,
      deleted_at: null,
      ...opts.each(o),
      ...(isRoot ? opts.rootOverrides : {}),
    };
    data.tasks.push(copy);
    fx.touched.add(copy.id);
    if (o.notes_length > 0) fx.notesCopies.push({ from: o.id, to: copy.id });
    if (isRoot) copyOfRoot = copy;
  }
  return copyOfRoot!;
}

function recur(data: WorkspaceData, ctx: OpContext, fx: Effects, task: StoredTask, closedAs: Status): { spawned: StoredTask | null; next_due: ISODate | null } {
  const rec = task.recurrence!;
  const next = nextOccurrence(rec, task.due_date, ctx.today);
  if (!next) {
    // The series is over. The task stays closed and stops repeating.
    task.recurrence = null;
    return { spawned: null, next_due: null };
  }
  const shift = task.due_date ? diffDays(next, task.due_date) : 0;
  const shifted = (d: ISODate | null) => (d && shift ? addDays(d, shift) : d);
  const index = indexTasks(data.tasks.filter((t) => !t.deleted_at));

  if (rec.mode === 'reset') {
    fx.events.push({ task_id: task.id, type: 'recurred', data: { closed_as: closedAs, was_due: task.due_date, next_due: next, occurrence: task.occurrence } });
    task.status = 'not_started';
    task.completed_at = null;
    task.due_date = next;
    task.occurrence += 1;
    task.calendar_sent_at = null;
    for (const d of descendantsOf(index, task.id)) {
      d.status = 'not_started';
      d.completed_at = null;
      d.due_date = shifted(d.due_date);
      d.updated_at = ctx.now;
      fx.touched.add(d.id);
    }
    return { spawned: null, next_due: next };
  }

  const series = task.series_id ?? ctx.newId('s');
  task.series_id = series;
  const siblings = siblingsOf(data, task.parent_id);
  const spawned = cloneSubtree(data, ctx, fx, task, {
    withSubtasks: true,
    include: () => true,
    each: (o) => ({ status: 'not_started', completed_at: null, due_date: shifted(o.due_date), series_id: o.series_id, occurrence: o.occurrence }),
    rootOverrides: {
      status: 'not_started',
      completed_at: null,
      due_date: next,
      series_id: series,
      occurrence: task.occurrence + 1,
      recurrence: { ...rec },
      position: positionAmong(siblings, { after_id: task.id }),
      owner_id: task.owner_id,
    },
  });
  // The closed one becomes history: it keeps its place in the series but no longer repeats.
  task.recurrence = null;
  fx.events.push({ task_id: task.id, type: 'recurred', data: { closed_as: closedAs, next_task: spawned.id, next_due: next } });
  fx.events.push({ task_id: spawned.id, type: 'created', data: { repeats_from: task.id } });
  return { spawned, next_due: next };
}

export interface DuplicateInput {
  include_subtasks?: boolean;
  /** Reopen everything in the copy. Default true. */
  reset_status?: boolean;
  title?: string;
}

export function duplicateTask(data: WorkspaceData, ctx: OpContext, fx: Effects, id: ID, input: DuplicateInput = {}): StoredTask {
  const s = scope(data, ctx);
  const task = s.get(id);
  const reset = input.reset_status !== false;
  const siblings = siblingsOf(data, task.parent_id);
  const copy = cloneSubtree(data, ctx, fx, task, {
    withSubtasks: input.include_subtasks !== false,
    include: (t) => s.canSee(t.id),
    each: (o) => ({
      owner_id: ctx.actor.id,
      series_id: null,
      occurrence: 1,
      ...(reset ? { status: 'not_started' as Status, completed_at: null } : {}),
    }),
    rootOverrides: {
      title: cleanTitle(input.title) || `${task.title} (copy)`.slice(0, MAX_TITLE),
      position: positionAmong(siblings, { after_id: task.id }),
    },
  });
  fx.events.push({ task_id: copy.id, type: 'duplicated', data: { from: task.id } });
  if (respaceIfCrowded(siblingsOf(data, task.parent_id))) siblingsOf(data, task.parent_id).forEach((t) => fx.touched.add(t.id));
  return copy;
}

// ---------------------------------------------------------------- tasks: move, delete, restore

export interface MoveInput {
  parent_id?: ID | null;
  before_id?: ID | null;
  after_id?: ID | null;
  first?: boolean;
}

export function moveTask(data: WorkspaceData, ctx: OpContext, fx: Effects, id: ID, input: MoveInput): StoredTask {
  const s = scope(data, ctx);
  const task = s.get(id);
  const newParentId = input.parent_id === undefined ? task.parent_id : input.parent_id;
  // Reordering among siblings is open to anyone who can see the task. Moving it under a different task
  // changes who inherits access to it, so that is left to whoever created it.
  if ((newParentId ?? null) !== (task.parent_id ?? null) && !s.isAdmin(task)) {
    fail('forbidden', 'Only the person who created a task can move it under a different task.');
  }
  let parentDepth = -1;
  if (newParentId) {
    if (newParentId === id) fail('invalid', 'A task cannot be its own parent.');
    // Staying under the same parent is only a reorder, so the mover need not be able to see that parent.
    const parent = (newParentId === task.parent_id ? s.index.byId.get(newParentId) : undefined) ?? s.get(newParentId);
    if (descendantsOf(s.index, id).some((d) => d.id === parent.id)) fail('invalid', 'A task cannot move inside one of its own subtasks.');
    parentDepth = s.computed.get(parent.id)!.depth;
  }
  if (parentDepth + 1 + subtreeHeight(s.index, id) > MAX_TASK_DEPTH) {
    fail('invalid', `That would nest tasks more than ${MAX_TASK_DEPTH} levels deep.`);
  }
  const from = task.parent_id;
  const siblings = siblingsOf(data, newParentId, id);
  task.position = positionAmong(siblings, { before_id: input.before_id, after_id: input.after_id, first: input.first });
  task.parent_id = newParentId;
  task.updated_at = ctx.now;
  fx.touched.add(id);
  for (const d of descendantsOf(s.index, id)) fx.touched.add(d.id);
  if (from !== newParentId) fx.events.push({ task_id: id, type: 'moved', data: { from, to: newParentId } });
  if (respaceIfCrowded(siblingsOf(data, newParentId))) siblingsOf(data, newParentId).forEach((t) => fx.touched.add(t.id));
  return task;
}

/** Moves a task and its subtasks to the trash. */
export function deleteTask(data: WorkspaceData, ctx: OpContext, fx: Effects, id: ID): ID[] {
  const s = scope(data, ctx);
  const task = s.get(id);
  if (!s.isAdmin(task)) fail('forbidden', 'Only the person who created a task can delete it.');
  const ids = [task, ...descendantsOf(s.index, id)].map((t) => t.id);
  for (const t of data.tasks) {
    if (ids.includes(t.id)) {
      t.deleted_at = ctx.now;
      fx.touched.add(t.id);
    }
  }
  fx.events.push({ task_id: id, type: 'deleted', data: { count: ids.length } });
  return ids;
}

/**
 * Every deleted task a person may see, restore or purge: the ones they created and, for the workspace owner,
 * the ones they could see before the delete. A task that was private to someone else stays private in the trash.
 * `tree` says who "the workspace" is for workspace sharing; without it only sharing by name counts.
 */
export function trashFor(data: WorkspaceData, viewerId: ID, role: Role, tree: TreeOptions = { humanMemberIds: [] }): StoredTask[] {
  // Deleted tasks are kept in the tree here on purpose, so each one keeps the audience it had.
  const computed = role === 'owner' ? computeTree(data.tasks as TaskInput[], tree) : null;
  return data.tasks.filter((t) => t.deleted_at && (t.owner_id === viewerId || (computed?.get(t.id)?.audience.includes(viewerId) ?? false)));
}

const trashRoot = (data: WorkspaceData, ctx: OpContext, id: ID): StoredTask => {
  const tree = { humanMemberIds: humanMemberIds(ctx.workspace, ctx.users) };
  const task = trashFor(data, ctx.actor.id, ctx.role, tree).find((t) => t.id === id);
  if (!task) fail('not_found', `There is no deleted task ${id}.`);
  return task!;
};

const trashedWith = (data: WorkspaceData, root: StoredTask): StoredTask[] => {
  const all = indexTasks(data.tasks);
  return [root, ...descendantsOf(all, root.id).filter((t) => t.deleted_at === root.deleted_at)];
};

export function restoreTask(data: WorkspaceData, ctx: OpContext, fx: Effects, id: ID): StoredTask {
  const task = trashRoot(data, ctx, id);
  const group = trashedWith(data, task);
  const parent = task.parent_id ? data.tasks.find((t) => t.id === task.parent_id) : undefined;
  if (!parent || parent.deleted_at) {
    task.parent_id = null;
    task.position = positionAmong(siblingsOf(data, null));
  }
  for (const t of group) {
    t.deleted_at = null;
    t.updated_at = ctx.now;
    fx.touched.add(t.id);
  }
  fx.events.push({ task_id: id, type: 'restored', data: {} });
  return task;
}

/** Removes a trashed task and its subtasks for good. */
export function purgeTask(data: WorkspaceData, ctx: OpContext, fx: Effects, id: ID): ID[] {
  const task = trashRoot(data, ctx, id);
  const all = indexTasks(data.tasks);
  const ids = new Set([task, ...descendantsOf(all, task.id)].map((t) => t.id));
  data.tasks = data.tasks.filter((t) => !ids.has(t.id));
  for (const gone of ids) fx.removed.add(gone);
  return [...ids];
}

/** The top of each deleted group the person may restore: deleted tasks whose parent is not deleted with them. */
export function trashRoots(data: WorkspaceData, viewerId: ID, role: Role, tree?: TreeOptions): StoredTask[] {
  const byId = new Map(data.tasks.map((t) => [t.id, t]));
  return trashFor(data, viewerId, role, tree)
    .filter((t) => {
      const p = t.parent_id ? byId.get(t.parent_id) : undefined;
      return !p || p.deleted_at !== t.deleted_at;
    })
    .sort((a, b) => (b.deleted_at ?? '').localeCompare(a.deleted_at ?? ''));
}

/** Records that a comment was added. The comment text itself is stored with the task's activity. */
export function noteComment(data: WorkspaceData, ctx: OpContext, fx: Effects, id: ID): StoredTask {
  const task = scope(data, ctx).get(id);
  task.comment_count += 1;
  task.updated_at = ctx.now;
  fx.touched.add(id);
  return task;
}

// ---------------------------------------------------------------- properties

export interface PropertyInput {
  name?: string;
  type?: PropType;
  description?: string;
  /** Existing options keep their id; an option without an id is new. */
  options?: { id?: ID; label: string; color?: OptionColor }[];
  position?: number;
}

function cleanOptions(ctx: OpContext, input: PropertyInput['options'], existing: PropOption[]): PropOption[] {
  const out: PropOption[] = [];
  const seen = new Set<string>();
  (input ?? []).forEach((o, i) => {
    const label = String(o.label ?? '').trim();
    if (!label || seen.has(label.toLowerCase())) return;
    seen.add(label.toLowerCase());
    const prior = existing.find((e) => e.id === o.id);
    out.push({
      id: prior?.id ?? ctx.newId('o'),
      label: label.slice(0, 80),
      color: OPTION_COLORS.includes(o.color as OptionColor) ? (o.color as OptionColor) : prior?.color ?? OPTION_COLORS[(existing.length + i + 1) % OPTION_COLORS.length],
    });
  });
  return out;
}

export function createProperty(data: WorkspaceData, ctx: OpContext, input: PropertyInput & { id?: ID }): PropertyDef {
  const name = String(input.name ?? '').trim();
  if (!name) fail('invalid', 'A property needs a name.');
  if (data.properties.some((p) => p.name.toLowerCase() === name.toLowerCase())) fail('conflict', `There is already a property called "${name}".`);
  if (!PROP_TYPES.includes(input.type as PropType)) fail('invalid', `type must be one of: ${PROP_TYPES.join(', ')}.`);
  const def: PropertyDef = {
    id: input.id && isId(input.id, 'p') && !data.properties.some((p) => p.id === input.id) ? input.id : ctx.newId('p'),
    name: name.slice(0, 80),
    type: input.type!,
    options: ['select', 'multi_select'].includes(input.type!) ? cleanOptions(ctx, input.options, []) : [],
    description: String(input.description ?? '').slice(0, 500),
    position: data.properties.reduce((m, p) => Math.max(m, p.position), 0) + 1024,
    created_by: ctx.actor.id,
    created_at: ctx.now,
  };
  data.properties.push(def);
  return def;
}

export function updateProperty(data: WorkspaceData, ctx: OpContext, fx: Effects, id: ID, input: PropertyInput): PropertyDef {
  const def = data.properties.find((p) => p.id === id) ?? fail('not_found', 'That property does not exist.');
  if (input.type !== undefined && input.type !== def.type) fail('invalid', 'A property cannot change type. Make a new one instead.');
  if (input.name !== undefined) {
    const name = String(input.name).trim();
    if (!name) fail('invalid', 'A property needs a name.');
    if (data.properties.some((p) => p.id !== id && p.name.toLowerCase() === name.toLowerCase())) fail('conflict', `There is already a property called "${name}".`);
    def.name = name.slice(0, 80);
  }
  if (input.description !== undefined) def.description = String(input.description).slice(0, 500);
  if (typeof input.position === 'number') def.position = input.position;
  if (input.options !== undefined && ['select', 'multi_select'].includes(def.type)) {
    const next = cleanOptions(ctx, input.options, def.options);
    const kept = new Set(next.map((o) => o.id));
    const dropped = def.options.filter((o) => !kept.has(o.id)).map((o) => o.id);
    def.options = next;
    if (dropped.length) stripOptionValues(data, fx, id, dropped);
  }
  return def;
}

function stripOptionValues(data: WorkspaceData, fx: Effects, propId: ID, optionIds: ID[]) {
  const strip = (props: PropValues): boolean => {
    const v = props[propId];
    if (typeof v === 'string' && optionIds.includes(v)) {
      delete props[propId];
      return true;
    }
    if (Array.isArray(v) && v.some((x) => optionIds.includes(x))) {
      props[propId] = v.filter((x) => !optionIds.includes(x));
      return true;
    }
    return false;
  };
  for (const t of data.tasks) if (strip(t.props)) fx.touched.add(t.id);
  for (const t of data.templates) strip(t.props);
}

export function deleteProperty(data: WorkspaceData, ctx: OpContext, fx: Effects, id: ID): void {
  const def = data.properties.find((p) => p.id === id) ?? fail('not_found', 'That property does not exist.');
  if (def.created_by !== ctx.actor.id && ctx.role !== 'owner') fail('forbidden', 'Only its creator or the workspace owner can delete a property.');
  data.properties = data.properties.filter((p) => p.id !== id);
  for (const t of data.tasks) {
    if (id in t.props) {
      delete t.props[id];
      fx.touched.add(t.id);
    }
  }
  for (const t of data.templates) delete t.props[id];
  for (const v of data.views) {
    v.config.visible_fields = v.config.visible_fields.filter((f) => f !== `prop:${id}`);
    if (v.config.group_by === `prop:${id}`) v.config.group_by = null;
    v.config.sort = v.config.sort.filter((r) => r.field !== `prop:${id}`);
  }
}

// ---------------------------------------------------------------- views

export interface ViewInput {
  id?: ID;
  name?: string;
  icon?: string | null;
  parent_id?: ID | null;
  before_id?: ID | null;
  after_id?: ID | null;
  config?: Partial<ViewConfig>;
  shared_with?: View['shared_with'];
  sample?: boolean;
}

const viewDepth = (views: View[], id: ID | null): number => {
  let depth = -1;
  let cur = id ? views.find((v) => v.id === id) : undefined;
  const seen = new Set<ID>();
  while (cur && !seen.has(cur.id)) {
    depth++;
    seen.add(cur.id);
    cur = cur.parent_id ? views.find((v) => v.id === cur!.parent_id) : undefined;
  }
  return depth;
};

const viewHeight = (views: View[], id: ID): number =>
  views.filter((v) => v.parent_id === id).reduce((m, c) => Math.max(m, 1 + viewHeight(views, c.id)), 0);

const viewDescendants = (views: View[], id: ID): View[] =>
  views.filter((v) => v.parent_id === id).flatMap((c) => [c, ...viewDescendants(views, c.id)]);

function cleanViewConfig(input: Partial<ViewConfig> | undefined, base: ViewConfig): ViewConfig {
  const c = { ...base, ...(input ?? {}) };
  return {
    layout: ['list', 'board', 'calendar'].includes(c.layout) ? c.layout : 'list',
    filter: c.filter && Array.isArray(c.filter.conditions) ? (c.filter as FilterGroup) : base.filter,
    inherit_parent_filter: c.inherit_parent_filter !== false,
    group_by: c.group_by ?? null,
    sort: Array.isArray(c.sort) && c.sort.length ? c.sort : base.sort,
    show_closed: c.show_closed === true,
    hierarchy: c.hierarchy === 'flat' ? 'flat' : 'tree',
    visible_fields: Array.isArray(c.visible_fields) ? c.visible_fields : base.visible_fields,
  };
}

function cleanSharedWith(ctx: OpContext, input: unknown): View['shared_with'] {
  if (input === 'workspace') return 'workspace';
  if (Array.isArray(input)) {
    const ids = [...new Set(input.map((u) => resolveUser(ctx, u)).filter((u): u is ID => !!u && u !== ctx.actor.id))];
    return ids.length ? ids : 'none';
  }
  return 'none';
}

const ownView = (data: WorkspaceData, ctx: OpContext, id: ID): View => {
  const view = data.views.find((v) => v.id === id);
  if (!view || !canSeeView(view, ctx.actor.id, ctx.actor.kind)) fail('not_found', 'That view does not exist.');
  if (view!.owner_id !== ctx.actor.id) fail('forbidden', 'This view belongs to someone else. Duplicate it to make your own.');
  return view!;
};

export const canSeeView = (view: View, viewerId: ID, kind: User['kind'] = 'human'): boolean =>
  view.owner_id === viewerId ||
  (view.shared_with === 'workspace' && kind === 'human') ||
  (Array.isArray(view.shared_with) && view.shared_with.includes(viewerId));

const ownSiblings = (data: WorkspaceData, ownerId: ID, parentId: ID | null, exceptId?: ID) =>
  data.views.filter((v) => v.owner_id === ownerId && v.parent_id === parentId && v.id !== exceptId).sort((a, b) => a.position - b.position);

export function createView(data: WorkspaceData, ctx: OpContext, input: ViewInput): View {
  const name = String(input.name ?? '').trim();
  if (!name) fail('invalid', 'A view needs a name.');
  let parentId: ID | null = null;
  if (input.parent_id) {
    const parent = ownView(data, ctx, input.parent_id);
    if (viewDepth(data.views, parent.id) + 1 > MAX_VIEW_DEPTH) fail('invalid', `Views nest at most ${MAX_VIEW_DEPTH} levels deep.`);
    parentId = parent.id;
  }
  const view: View = {
    id: input.id && isId(input.id, 'v') && !data.views.some((v) => v.id === input.id) ? input.id : ctx.newId('v'),
    workspace_id: ctx.workspace.id,
    owner_id: ctx.actor.id,
    parent_id: parentId,
    position: positionAmong(ownSiblings(data, ctx.actor.id, parentId), { before_id: input.before_id, after_id: input.after_id }),
    name: name.slice(0, 120),
    icon: input.icon ? String(input.icon).slice(0, 8) : null,
    config: cleanViewConfig(input.config, DEFAULT_VIEW_CONFIG),
    shared_with: cleanSharedWith(ctx, input.shared_with),
    sample: input.sample === true,
    created_at: ctx.now,
    updated_at: ctx.now,
  };
  data.views.push(view);
  return view;
}

export function updateView(data: WorkspaceData, ctx: OpContext, id: ID, input: ViewInput): View {
  const view = ownView(data, ctx, id);
  if (input.name !== undefined) {
    const name = String(input.name).trim();
    if (!name) fail('invalid', 'A view needs a name.');
    view.name = name.slice(0, 120);
  }
  if (input.icon !== undefined) view.icon = input.icon ? String(input.icon).slice(0, 8) : null;
  if (input.config !== undefined) view.config = cleanViewConfig(input.config, view.config);
  if (input.shared_with !== undefined) view.shared_with = cleanSharedWith(ctx, input.shared_with);
  if (input.parent_id !== undefined || input.before_id !== undefined || input.after_id !== undefined) {
    const parentId = input.parent_id === undefined ? view.parent_id : input.parent_id;
    if (parentId) {
      if (parentId === id || viewDescendants(data.views, id).some((d) => d.id === parentId)) fail('invalid', 'A view cannot move inside itself.');
      const parent = ownView(data, ctx, parentId);
      if (viewDepth(data.views, parent.id) + 1 + viewHeight(data.views, id) > MAX_VIEW_DEPTH) fail('invalid', `Views nest at most ${MAX_VIEW_DEPTH} levels deep.`);
    }
    view.position = positionAmong(ownSiblings(data, ctx.actor.id, parentId ?? null, id), { before_id: input.before_id, after_id: input.after_id });
    view.parent_id = parentId ?? null;
    respaceIfCrowded(ownSiblings(data, ctx.actor.id, parentId ?? null));
  }
  view.updated_at = ctx.now;
  return view;
}

/** Deletes a view and the views nested inside it. */
export function deleteView(data: WorkspaceData, ctx: OpContext, id: ID): ID[] {
  const view = ownView(data, ctx, id);
  const ids = new Set([view.id, ...viewDescendants(data.views, id).filter((v) => v.owner_id === ctx.actor.id).map((v) => v.id)]);
  data.views = data.views.filter((v) => !ids.has(v.id));
  for (const v of data.views) if (v.parent_id && ids.has(v.parent_id)) v.parent_id = null;
  return [...ids];
}

/** Works on a view someone shared with you: the copy is yours. */
export function duplicateView(data: WorkspaceData, ctx: OpContext, id: ID): View {
  const view = data.views.find((v) => v.id === id && canSeeView(v, ctx.actor.id, ctx.actor.kind)) ?? fail('not_found', 'That view does not exist.');
  const mine = view.owner_id === ctx.actor.id;
  const projected = projectViews(data, ctx.actor.id, ctx.actor.kind).find((v) => v.id === id);
  const filter = !mine && projected?.base_filter ? andFilters(projected.base_filter, view.config.filter) : view.config.filter;
  return createView(data, ctx, {
    name: mine ? `${view.name} (copy)` : view.name,
    icon: view.icon,
    parent_id: mine ? view.parent_id : null,
    after_id: mine ? view.id : null,
    config: { ...JSON.parse(JSON.stringify(view.config)), filter: JSON.parse(JSON.stringify(filter)) },
  });
}

export type ViewOut = View & { base_filter?: FilterGroup };

/**
 * The views one person sees: their own, and those shared with them. A shared view whose parent was not shared
 * carries the filters it inherits, so it selects the same tasks for its reader as for its owner.
 */
export function projectViews(data: WorkspaceData, viewerId: ID, kind: User['kind'] = 'human'): ViewOut[] {
  const byId = new Map(data.views.map((v) => [v.id, v]));
  const visible = data.views.filter((v) => canSeeView(v, viewerId, kind));
  const visibleIds = new Set(visible.map((v) => v.id));
  return visible.map((v) => {
    if (!v.parent_id || visibleIds.has(v.parent_id)) return { ...v };
    const chain: FilterGroup[] = [];
    let cur: View | undefined = v;
    const seen = new Set<ID>([v.id]);
    while (cur && cur.config.inherit_parent_filter && cur.parent_id) {
      const parent = byId.get(cur.parent_id);
      if (!parent || seen.has(parent.id)) break;
      chain.unshift(parent.config.filter);
      seen.add(parent.id);
      cur = parent;
    }
    const base = andFilters(...chain);
    return { ...v, parent_id: null, ...(base.conditions.length ? { base_filter: base } : {}) };
  });
}

// ---------------------------------------------------------------- templates

export interface TemplateInput {
  id?: ID;
  name?: string;
  icon?: string | null;
  kind?: 'folder' | 'template';
  parent_id?: ID | null;
  before_id?: ID | null;
  after_id?: ID | null;
  props?: Record<string, unknown>;
  props_unset?: string[];
  defaults?: TemplateDefaults;
  shared?: boolean;
  sample?: boolean;
}

export const canSeeTemplate = (t: Template, viewerId: ID) => t.shared || t.owner_id === viewerId;

const templateDepth = (list: Template[], id: ID | null): number => {
  let depth = -1;
  let cur = id ? list.find((t) => t.id === id) : undefined;
  const seen = new Set<ID>();
  while (cur && !seen.has(cur.id)) {
    depth++;
    seen.add(cur.id);
    cur = cur.parent_id ? list.find((t) => t.id === cur!.parent_id) : undefined;
  }
  return depth;
};

const templateDescendants = (list: Template[], id: ID): Template[] =>
  list.filter((t) => t.parent_id === id).flatMap((c) => [c, ...templateDescendants(list, c.id)]);

const templateHeight = (list: Template[], id: ID): number =>
  list.filter((t) => t.parent_id === id).reduce((m, c) => Math.max(m, 1 + templateHeight(list, c.id)), 0);

const editableTemplate = (data: WorkspaceData, ctx: OpContext, id: ID): Template => {
  const t = data.templates.find((x) => x.id === id && canSeeTemplate(x, ctx.actor.id));
  if (!t) fail('not_found', 'That template does not exist.');
  if (t!.owner_id !== ctx.actor.id && ctx.role !== 'owner') fail('forbidden', 'Only its creator or the workspace owner can change a template.');
  return t!;
};

function cleanDefaults(ctx: OpContext, input: TemplateDefaults | undefined): TemplateDefaults {
  const d = input ?? {};
  const out: TemplateDefaults = {};
  if (d.title) out.title = cleanTitle(d.title);
  if (d.status) out.status = cleanStatus(d.status);
  if (d.assignee_id !== undefined && d.assignee_id !== null) out.assignee_id = resolveUser(ctx, d.assignee_id);
  if (typeof d.due_in_days === 'number' && Number.isFinite(d.due_in_days)) out.due_in_days = Math.trunc(d.due_in_days);
  if (d.recurrence) out.recurrence = cleanRecurrence(d.recurrence);
  if (d.sharing) out.sharing = cleanSharing(ctx, d.sharing);
  if (d.notes) out.notes = String(d.notes).slice(0, MAX_NOTES);
  return out;
}

const templateSiblings = (data: WorkspaceData, parentId: ID | null, exceptId?: ID) =>
  data.templates.filter((t) => t.parent_id === parentId && t.id !== exceptId).sort((a, b) => a.position - b.position);

export function createTemplate(data: WorkspaceData, ctx: OpContext, input: TemplateInput): Template {
  const name = String(input.name ?? '').trim();
  if (!name) fail('invalid', 'A template needs a name.');
  let parentId: ID | null = null;
  if (input.parent_id) {
    const parent = data.templates.find((t) => t.id === input.parent_id && canSeeTemplate(t, ctx.actor.id)) ?? fail('not_found', 'That folder does not exist.');
    if (parent.kind !== 'folder') fail('invalid', 'Templates can only go inside folders.');
    if (templateDepth(data.templates, parent.id) + 1 > MAX_TEMPLATE_DEPTH) fail('invalid', `Template folders nest at most ${MAX_TEMPLATE_DEPTH} levels deep.`);
    parentId = parent.id;
  }
  const tpl: Template = {
    id: input.id && isId(input.id, 'tpl') && !data.templates.some((t) => t.id === input.id) ? input.id : ctx.newId('tpl'),
    workspace_id: ctx.workspace.id,
    owner_id: ctx.actor.id,
    parent_id: parentId,
    kind: input.kind === 'folder' ? 'folder' : 'template',
    position: positionAmong(templateSiblings(data, parentId), { before_id: input.before_id, after_id: input.after_id }),
    name: name.slice(0, 120),
    icon: input.icon ? String(input.icon).slice(0, 8) : null,
    props: input.kind === 'folder' ? {} : normalizeProps(data, ctx, input.props),
    defaults: input.kind === 'folder' ? {} : cleanDefaults(ctx, input.defaults),
    shared: input.shared === true,
    sample: input.sample === true,
    created_at: ctx.now,
    updated_at: ctx.now,
  };
  data.templates.push(tpl);
  return tpl;
}

export function updateTemplate(data: WorkspaceData, ctx: OpContext, id: ID, input: TemplateInput): Template {
  const tpl = editableTemplate(data, ctx, id);
  if (input.name !== undefined) {
    const name = String(input.name).trim();
    if (!name) fail('invalid', 'A template needs a name.');
    tpl.name = name.slice(0, 120);
  }
  if (input.icon !== undefined) tpl.icon = input.icon ? String(input.icon).slice(0, 8) : null;
  if (input.shared !== undefined) tpl.shared = input.shared === true;
  if (tpl.kind === 'template') {
    if (input.props !== undefined) tpl.props = { ...tpl.props, ...normalizeProps(data, ctx, input.props) };
    for (const ref of input.props_unset ?? []) {
      const def = findProperty(data, String(ref));
      if (def) delete tpl.props[def.id];
    }
    // A template only stores values to stamp on a task, so an empty one is simply left out.
    for (const [k, v] of Object.entries(tpl.props)) if (v === null || (Array.isArray(v) && v.length === 0)) delete tpl.props[k];
    if (input.defaults !== undefined) tpl.defaults = cleanDefaults(ctx, input.defaults);
  }
  if (input.parent_id !== undefined || input.before_id !== undefined || input.after_id !== undefined) {
    const parentId = input.parent_id === undefined ? tpl.parent_id : input.parent_id;
    if (parentId) {
      if (parentId === id || templateDescendants(data.templates, id).some((d) => d.id === parentId)) fail('invalid', 'A folder cannot move inside itself.');
      const parent = data.templates.find((t) => t.id === parentId && canSeeTemplate(t, ctx.actor.id)) ?? fail('not_found', 'That folder does not exist.');
      if (parent.kind !== 'folder') fail('invalid', 'Templates can only go inside folders.');
      if (templateDepth(data.templates, parent.id) + 1 + templateHeight(data.templates, id) > MAX_TEMPLATE_DEPTH) fail('invalid', `Template folders nest at most ${MAX_TEMPLATE_DEPTH} levels deep.`);
    }
    tpl.position = positionAmong(templateSiblings(data, parentId ?? null, id), { before_id: input.before_id, after_id: input.after_id });
    tpl.parent_id = parentId ?? null;
    respaceIfCrowded(templateSiblings(data, parentId ?? null));
  }
  tpl.updated_at = ctx.now;
  return tpl;
}

/** Deletes a template, or a folder and everything in it. */
export function deleteTemplate(data: WorkspaceData, ctx: OpContext, id: ID): ID[] {
  const tpl = editableTemplate(data, ctx, id);
  const ids = new Set([tpl.id, ...templateDescendants(data.templates, id).map((t) => t.id)]);
  data.templates = data.templates.filter((t) => !ids.has(t.id));
  return [...ids];
}

/** The templates one person sees. One whose folder they cannot see moves to the top level. */
export function projectTemplates(data: WorkspaceData, viewerId: ID): Template[] {
  const visible = data.templates.filter((t) => canSeeTemplate(t, viewerId));
  const ids = new Set(visible.map((t) => t.id));
  return visible.map((t) => (t.parent_id && !ids.has(t.parent_id) ? { ...t, parent_id: null } : { ...t }));
}

// ---------------------------------------------------------------- example content

/** Removes the example tasks, views and templates created at first sign-in. Properties stay. */
export function clearSamples(data: WorkspaceData, ctx: OpContext, fx: Effects): { tasks: number; views: number; templates: number } {
  const mine = (ownerId: ID) => ownerId === ctx.actor.id || ctx.role === 'owner';
  const taskIds = new Set(data.tasks.filter((t) => t.sample && mine(t.owner_id)).map((t) => t.id));
  // A real task filed under an example task moves to the top level instead of disappearing with it.
  for (const t of data.tasks) {
    if (!taskIds.has(t.id) && t.parent_id && taskIds.has(t.parent_id)) {
      t.parent_id = null;
      fx.touched.add(t.id);
    }
  }
  data.tasks = data.tasks.filter((t) => !taskIds.has(t.id));
  for (const id of taskIds) fx.removed.add(id);
  const viewIds = new Set(data.views.filter((v) => v.sample && mine(v.owner_id)).map((v) => v.id));
  for (const v of data.views) if (!viewIds.has(v.id) && v.parent_id && viewIds.has(v.parent_id)) v.parent_id = null;
  data.views = data.views.filter((v) => !viewIds.has(v.id));
  const tplIds = new Set(data.templates.filter((t) => t.sample && mine(t.owner_id)).map((t) => t.id));
  for (const t of data.templates) if (!tplIds.has(t.id) && t.parent_id && tplIds.has(t.parent_id)) t.parent_id = null;
  data.templates = data.templates.filter((t) => !tplIds.has(t.id));
  return { tasks: taskIds.size, views: viewIds.size, templates: tplIds.size };
}
