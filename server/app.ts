// The HTTP API. A thin shell around shared/: work out who is calling, load the workspace, run the
// rule that shared/ already has, save, and answer. No product rule is decided in this file.
import { Hono } from 'hono';
import type { Context } from 'hono';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import type {
  Bootstrap, Condition, FilterGroup, ID, ISODate, ISODateTime, PropertyDef, PublicConfig, Role, SortRule, Task,
  User, Workspace, WorkspaceData,
} from '../shared/types';
import { DATE_PRESETS, MAX_TASK_DEPTH, STATUSES } from '../shared/types';
import { googleCalendarUrl } from '../shared/calendar';
import { isISODate, todayIn } from '../shared/dates';
import { newId } from '../shared/ids';
import { byPosition, indexTasks, materialize, projectForViewer } from '../shared/tree';
import {
  andFilters, compareTasks, evaluateView, resolveViewFilter, type FilterContext,
} from '../shared/filter';
import {
  OpError, clearSamples, createProperty, createTask, createTemplate, createView, deleteProperty, deleteTask,
  deleteTemplate, deleteView, duplicateTask, duplicateView, humanMemberIds, moveTask, newEffects, noteComment,
  projectTemplates, projectViews, purgeTask, resolveUser, restoreTask, trashFor, trashRoots, updateProperty,
  updateTask, updateTemplate, updateView,
  type CreateTaskInput, type DuplicateInput, type Effects, type MoveInput, type OpContext, type PropertyInput,
  type TemplateInput, type UpdateTaskInput, type ViewInput, type ViewOut,
} from '../shared/ops';
import { seedMember, seedOwner } from '../shared/starter';
import {
  LAST_USED_EVERY_MS, LINK_HOURS, SESSION_COOKIE, SESSION_SECONDS, TOKEN_PREFIX, bearerOf, cleanDomain, cleanEmail,
  domainOf, newApiToken, newLinkToken, readSession, safeEqual, sha256, signSession, verifyGoogleCredential,
  type GoogleProfile,
} from './auth';
import { guide } from './guide';
import { Repo, type GlobalDoc, type StoredToken } from './repo';
import { StoreBusyError, type Store } from './store';

// ---------------------------------------------------------------- what the app is given

export type Environment = 'production' | 'preview' | 'local';

export interface AppEnv {
  sessionSecret: string;
  /** Google sign-in is off when this is null. */
  googleClientId: string | null;
  /** Lets an operator make sign-in links and agent tokens before anyone has signed in. Off when null. */
  bootstrapSecret: string | null;
  /** Used once, when the workspace is first created. After that the workspace's own settings rule. */
  allowedDomains: string[];
  workspaceName: string;
  timezone: string;
  appName: string;
  /** When false, a first sign-in adds no example content: no tasks, views, templates or properties. */
  starterContent: boolean;
  environment: Environment;
}

/** What an operator reads with the bootstrap secret. It names no person and holds no secret. */
export interface SiteSetup {
  app_name: string;
  environment: Environment;
  google_client_id: string | null;
  starter_content: boolean;
  /** Null until the first request that needs the workspace has created it. */
  workspace: { name: string; allowed_domains: string[]; people: number; has_owner: boolean; agents: number } | null;
}

export interface AppDeps {
  store: Store;
  env: AppEnv;
  /** Checks a Google ID token. Tests pass their own; by default Google's public keys are used. */
  verifyGoogle?: (credential: string) => Promise<GoogleProfile>;
  now?: () => Date;
}

/** "https://Example.test:8443/x" or "example.test" -> "example.test". Null when there is no host in it. */
function hostNameOf(text: string | undefined | null): string | null {
  const trimmed = (text ?? '').trim();
  if (!trimmed) return null;
  try {
    return new URL(trimmed.includes('://') ? trimmed : `https://${trimmed}`).hostname.toLowerCase() || null;
  } catch {
    return null;
  }
}

/**
 * Which environment a request belongs to, and so which data it may touch. Decided for each request from
 * the host it was sent to. Production is only ever an exact match on a known production host; every other
 * deployed host (deploy previews, branch deploys, a deploy's own permalink) is a preview and gets preview data.
 */
export function environmentFor(
  requestHost: string,
  opts: { netlifyDev?: boolean; siteUrl?: string | null; prodHosts?: string | null },
): Environment {
  const host = hostNameOf(requestHost);
  if (opts.netlifyDev || host === 'localhost' || host === '127.0.0.1') return 'local';
  const production = [hostNameOf(opts.siteUrl), ...(opts.prodHosts ?? '').split(',').map(hostNameOf)].filter(Boolean);
  return host !== null && production.includes(host) ? 'production' : 'preview';
}

/**
 * Reads an on/off setting from the environment. Unset or empty means `fallback`. A value that is neither on
 * nor off comes back as null, so the caller can stop instead of guessing what a typing mistake meant.
 */
export function onOffSetting(value: string | undefined | null, fallback: boolean): boolean | null {
  const text = (value ?? '').trim().toLowerCase();
  if (!text) return fallback;
  if (['on', 'true', '1', 'yes'].includes(text)) return true;
  if (['off', 'false', '0', 'no'].includes(text)) return false;
  return null;
}

// ---------------------------------------------------------------- small pieces

const BASE = '/api/v1';
const CHANGING = new Set(['POST', 'PATCH', 'PUT', 'DELETE']);
const MAX_BODY = 2_000_000;
const MAX_COMMENT = 20_000;
const MAX_TASKS_PER_REQUEST = 500;
const DEFAULT_LIMIT = 500;
const MAX_LIMIT = 5000;

type ErrorStatus = 400 | 401 | 403 | 404 | 409 | 422 | 500;

/** An error the API answers with as-is. The message is shown to people, so it is plain English. */
class HttpError extends Error {
  constructor(public status: ErrorStatus, public code: string, message: string) {
    super(message);
    this.name = 'HttpError';
  }
}

const invalid = (message: string): never => {
  throw new OpError('invalid', message);
};
const unauthenticated = (message: string) => new HttpError(401, 'unauthenticated', message);
const forbidden = (message: string) => new HttpError(403, 'forbidden', message);
const noSuchRoute = () => new HttpError(404, 'not_found', 'There is nothing at that address.');
// The same words whether a task does not exist or the caller may not see it, so the answer gives nothing away.
const noSuchTask = (id: string) => new OpError('not_found', `There is no task ${id.slice(0, 40)}.`);

/** Who is making the request, and the workspace they are in. */
interface Caller {
  user: User;
  role: Role;
  workspace: Workspace;
  /** Every member of the workspace, agents included. */
  users: User[];
}

type Vars = {
  now: Date;
  caller: Caller;
  /** The JSON body of a request that changes something. Empty when it sent none. */
  body: Record<string, unknown>;
  /** True when the request carried the bootstrap secret instead of a person's or an agent's identity. */
  bootstrap: boolean;
};
type Ctx = Context<{ Variables: Vars }>;

// Hono can type every response for a typed client. Nothing uses that here, so skip the work.
const send = (c: Ctx, data: unknown, status: 200 | 201 = 200): Response => c.json(data as {}, status);

const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const isStringList = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === 'string');
const isJsonType = (header: string | undefined) => /^application\/([a-z0-9.+-]+\+)?json\b/i.test(header ?? '');

const treeOf = (who: Caller) => ({ humanMemberIds: humanMemberIds(who.workspace, who.users) });

/** Every task the caller can see, with computed fields. The only way task data leaves this file. */
function visibleTasks(data: WorkspaceData, who: Caller): Task[] {
  const tree = treeOf(who);
  return materialize(projectForViewer(data.tasks, who.user.id, tree), tree);
}

const filterContext = (data: WorkspaceData, who: Caller, today: ISODate): FilterContext => ({
  me: who.user.id,
  today,
  weekStartsOn: who.workspace.week_starts_on,
  timezone: who.workspace.timezone,
  properties: new Map(data.properties.map((p) => [p.id, p])),
  users: new Map(who.users.map((u) => [u.id, u])),
});

const publicToken = ({ hash: _hash, ...token }: StoredToken) => token;

function callerFrom(global: GlobalDoc, userId: ID): Caller | null {
  const workspace = global.workspaces[0];
  const user = global.users.find((u) => u.id === userId);
  const member = workspace?.members.find((m) => m.user_id === userId);
  if (!workspace || !user || !member) return null;
  const memberIds = new Set(workspace.members.map((m) => m.user_id));
  return { user, role: member.role, workspace, users: global.users.filter((u) => memberIds.has(u.id)) };
}

// ---------------------------------------------------------------- checking what callers send
// shared/ cleans values (dates, statuses, names in place of ids). These checks only make sure the JSON
// has the shape shared/ expects, so a wrong type becomes a clear message instead of a crash.

function textField(body: Record<string, unknown>, key: string) {
  const v = body[key];
  if (v !== undefined && v !== null && typeof v !== 'string') invalid(`${key} must be text.`);
}

function propsField(body: Record<string, unknown>) {
  if (body.props !== undefined && body.props !== null && !isRecord(body.props)) {
    invalid('props must be an object that maps a property name or id to its value.');
  }
  if (body.props_unset !== undefined && !isStringList(body.props_unset)) {
    invalid('props_unset must be a list of property names or ids.');
  }
}

function taskInput(raw: unknown, budget = { left: MAX_TASKS_PER_REQUEST }, depth = 0): CreateTaskInput {
  if (!isRecord(raw)) return invalid('Each task must be a JSON object.');
  if (depth > MAX_TASK_DEPTH) invalid(`Tasks nest at most ${MAX_TASK_DEPTH} levels deep.`);
  if (--budget.left < 0) invalid(`One request can create at most ${MAX_TASKS_PER_REQUEST} tasks.`);
  textField(raw, 'title');
  textField(raw, 'notes');
  propsField(raw);
  const children = raw.children ?? [];
  if (!Array.isArray(children)) return invalid('children must be a list of tasks.');
  return { ...raw, children: children.map((child) => taskInput(child, budget, depth + 1)) } as CreateTaskInput;
}

function taskPatch(body: Record<string, unknown>): UpdateTaskInput {
  textField(body, 'title');
  textField(body, 'notes');
  propsField(body);
  // null clears the notes, the same as an empty string.
  return { ...body, ...(body.notes === null ? { notes: '' } : {}) } as UpdateTaskInput;
}

function propertyInput(body: Record<string, unknown>): PropertyInput & { id?: ID } {
  textField(body, 'name');
  textField(body, 'description');
  if (body.options === undefined || body.options === null) return { ...body, options: undefined } as PropertyInput;
  if (!Array.isArray(body.options)) return invalid('options must be a list.');
  // An option may be given as just its label.
  const options = body.options.map((o) => (typeof o === 'string' ? { label: o } : o));
  if (!options.every((o) => isRecord(o) && typeof o.label === 'string')) invalid('Each option needs a label.');
  return { ...body, options } as PropertyInput;
}

const BUILT_IN_FIELDS = [
  'title', 'status', 'due_date', 'assignee', 'owner', 'created_at', 'updated_at', 'completed_at',
  'recurring', 'has_children', 'top_level', 'shared', 'has_notes', 'parent', 'ancestor',
];
const FILTER_OPS = [
  'is', 'is_not', 'in', 'not_in', 'contains', 'not_contains', 'contains_all', 'is_empty', 'is_not_empty',
  'before', 'after', 'on_or_before', 'on_or_after', 'within', 'gt', 'gte', 'lt', 'lte', 'is_true', 'is_false',
];
const isFieldName = (v: unknown): v is string =>
  typeof v === 'string' && (BUILT_IN_FIELDS.includes(v) || (v.startsWith('prop:') && v.length > 5));

/**
 * Checks that a filter is well formed and returns a clean copy.
 * With `properties`, a condition on a property that does not exist is refused too. That is for filters typed
 * into a request; a saved view may outlive a property, and shared/ already ignores such a condition.
 */
function checkFilter(raw: unknown, properties: PropertyDef[] | null, depth = 0): FilterGroup {
  if (!isRecord(raw) || !Array.isArray(raw.conditions)) {
    return invalid('A filter looks like { "combinator": "and", "conditions": [ … ] }.');
  }
  if (raw.combinator !== 'and' && raw.combinator !== 'or') invalid('A filter\'s combinator must be "and" or "or".');
  if (depth > 6) invalid('That filter is nested too deeply.');
  if (raw.conditions.length > 100) invalid('That filter has too many conditions.');
  const conditions = raw.conditions.map((c): Condition | FilterGroup => {
    if (isRecord(c) && (c.combinator !== undefined || c.conditions !== undefined)) return checkFilter(c, properties, depth + 1);
    if (!isRecord(c) || !isFieldName(c.field)) {
      return invalid(`A filter condition needs a field: one of ${BUILT_IN_FIELDS.join(', ')}, or prop:<property id>.`);
    }
    const field = c.field;
    if (!FILTER_OPS.includes(c.op as string)) invalid(`"${String(c.op)}" is not a filter operator. Use one of: ${FILTER_OPS.join(', ')}.`);
    if (properties) {
      if (field.startsWith('prop:') && !properties.some((p) => p.id === field.slice(5))) {
        invalid(`There is no property with the id "${field.slice(5)}". GET ${BASE}/properties lists them.`);
      }
      if (c.op === 'within' && !DATE_PRESETS.includes(c.value as never)) invalid(`"within" takes one of: ${DATE_PRESETS.join(', ')}.`);
    }
    return { field, op: c.op, ...(c.value !== undefined ? { value: c.value } : {}) } as Condition;
  });
  return { combinator: raw.combinator as 'and' | 'or', conditions };
}

/** "due_date:asc,title:desc", or a list of { field, dir }. The direction may be left off. */
function sortRules(raw: unknown, properties: PropertyDef[]): SortRule[] {
  const parts: unknown[] = typeof raw === 'string' ? raw.split(',').map((s) => s.trim()).filter(Boolean) : Array.isArray(raw) ? raw : invalid('sort looks like "due_date:asc,title:asc".');
  return parts.map((part): SortRule => {
    let field: unknown;
    let dir: unknown = 'asc';
    if (typeof part === 'string') {
      // A property's field name has a colon of its own (prop:p_…), so only a trailing :asc or :desc is the direction.
      const match = /^(.*?)(?::(asc|desc))?$/.exec(part)!;
      field = match[1];
      dir = match[2] ?? 'asc';
    } else if (isRecord(part)) {
      field = part.field;
      dir = part.dir ?? 'asc';
    }
    if (dir !== 'asc' && dir !== 'desc') return invalid('A sort direction is "asc" or "desc".');
    if (field !== 'manual' && !isFieldName(field)) {
      return invalid(`"${String(field)}" cannot be sorted by. Use manual, ${BUILT_IN_FIELDS.join(', ')}, or prop:<property id>, then :asc or :desc.`);
    }
    const name: string = field;
    if (name.startsWith('prop:') && !properties.some((p) => p.id === name.slice(5))) {
      return invalid(`There is no property with the id "${name.slice(5)}".`);
    }
    return { field: name as SortRule['field'], dir };
  });
}

/** Checks the parts of a view's settings that would break every reader of the view if they were malformed. */
function viewInput(body: Record<string, unknown>): ViewInput {
  textField(body, 'name');
  const sharedWith = body.shared_with;
  if (sharedWith !== undefined && sharedWith !== 'none' && sharedWith !== 'workspace' && !isStringList(sharedWith)) {
    invalid('shared_with must be "none", "workspace" or a list of people.');
  }
  if (body.config === undefined || body.config === null) return { ...body, config: undefined } as ViewInput;
  if (!isRecord(body.config)) return invalid('config must be an object.');
  const config: Record<string, unknown> = { ...body.config };
  if (config.filter !== undefined) config.filter = checkFilter(config.filter, null);
  if (config.sort !== undefined) {
    const ok = Array.isArray(config.sort) && config.sort.every((r) => isRecord(r) && (r.field === 'manual' || isFieldName(r.field)) && (r.dir === 'asc' || r.dir === 'desc'));
    if (!ok) invalid('config.sort must be a list like [{ "field": "due_date", "dir": "asc" }].');
  }
  if (config.visible_fields !== undefined && !(Array.isArray(config.visible_fields) && config.visible_fields.every(isFieldName))) {
    invalid('config.visible_fields must be a list of field names.');
  }
  if (config.group_by !== undefined && config.group_by !== null && !isFieldName(config.group_by)) {
    invalid('config.group_by must be a field name, or null.');
  }
  return { ...body, config } as ViewInput;
}

function templateInput(body: Record<string, unknown>): TemplateInput {
  textField(body, 'name');
  propsField(body);
  if (body.defaults !== undefined && body.defaults !== null && !isRecord(body.defaults)) invalid('defaults must be an object.');
  if (isRecord(body.defaults)) {
    textField(body.defaults, 'title');
    textField(body.defaults, 'notes');
  }
  return { ...body, defaults: body.defaults ?? undefined } as TemplateInput;
}

// ---------------------------------------------------------------- reading tasks

/** One list request, from the query string or from a JSON body. Checked against the workspace in runQuery. */
interface TaskQuery {
  view: unknown;
  filter: unknown;
  q: unknown;
  status: unknown;
  assignee: unknown;
  parent: unknown;
  ancestor: unknown;
  due: unknown;
  include_closed: unknown;
  sort: unknown;
  limit: unknown;
  offset: unknown;
}

const given = (v: unknown): v is string | number | boolean | object => v !== undefined && v !== null && v !== '';

function statusCondition(raw: unknown): Condition {
  const names = String(raw).split(',').map((s) => s.trim()).filter(Boolean);
  const values = names.map((name) => {
    if (name === 'open' || name === 'closed') return `@${name}`;
    if (!(STATUSES as readonly string[]).includes(name)) invalid(`status must be open, closed, or any of: ${STATUSES.join(', ')}.`);
    return name;
  });
  return { field: 'status', op: 'in', value: values };
}

/** The caller's tasks in outline order: each task followed by its subtasks, the way the app lists them. */
function outlineOrder(rows: Task[], all: Task[]): Task[] {
  const index = indexTasks(all);
  const rank = new Map<ID, number>();
  const walk = (parentId: ID | null) => {
    for (const t of index.children.get(parentId) ?? []) {
      rank.set(t.id, rank.size);
      walk(t.id);
    }
  };
  walk(null);
  return [...rows].sort((a, b) => (rank.get(a.id) ?? 0) - (rank.get(b.id) ?? 0));
}

function orderTasks(rows: Task[], all: Task[], rules: SortRule[] | null, fctx: FilterContext): Task[] {
  // "Manual" order only means something among siblings, so for a whole list it is the outline.
  if (!rules || rules.every((r) => r.field === 'manual')) {
    const outline = outlineOrder(rows, all);
    return rules?.[0]?.dir === 'desc' ? outline.reverse() : outline;
  }
  return [...rows].sort((a, b) => compareTasks(a, b, rules, fctx));
}

function runQuery(data: WorkspaceData, who: Caller, ctx: OpContext, query: TaskQuery): { tasks: Task[]; total: number } {
  const all = visibleTasks(data, who);
  const fctx = filterContext(data, who, ctx.today);
  const filters: FilterGroup[] = [];
  let showClosed = query.include_closed === true || query.include_closed === 'true';
  let sort: SortRule[] | null = given(query.sort) ? sortRules(query.sort, data.properties) : null;

  if (given(query.view)) {
    const views = projectViews(data, who.user.id, who.user.kind);
    const view = views.find((v) => v.id === query.view);
    if (!view) throw new OpError('not_found', 'That view does not exist.');
    filters.push(resolveViewFilter(view, views));
    showClosed ||= view.config.show_closed;
    sort ??= view.config.sort;
  }

  if (given(query.filter)) {
    let raw = query.filter;
    if (typeof raw === 'string') {
      try {
        raw = JSON.parse(raw);
      } catch {
        throw new HttpError(400, 'bad_request', 'The filter is not valid JSON.');
      }
    }
    filters.push(checkFilter(raw, data.properties));
  }

  const extra: Condition[] = [];
  if (given(query.status)) extra.push(statusCondition(query.status));
  if (given(query.assignee)) {
    const ref = String(query.assignee);
    if (ref === 'none') extra.push({ field: 'assignee', op: 'is_empty' });
    else extra.push({ field: 'assignee', op: 'is', value: ref === 'me' ? '@me' : resolveUser(ctx, ref) });
  }
  if (given(query.parent) && query.parent !== 'none') extra.push({ field: 'parent', op: 'is', value: String(query.parent) });
  if (given(query.ancestor)) extra.push({ field: 'ancestor', op: 'is', value: String(query.ancestor) });
  if (given(query.due)) {
    if (!DATE_PRESETS.includes(query.due as never)) invalid(`due must be one of: ${DATE_PRESETS.join(', ')}.`);
    extra.push({ field: 'due_date', op: 'within', value: query.due });
  }
  if (extra.length) filters.push({ combinator: 'and', conditions: extra });

  // evaluateView also decides when closed tasks show: when asked for, or when a filter names a status.
  const { matched } = evaluateView(all, { show_closed: showClosed, hierarchy: 'flat' }, andFilters(...filters), fctx);
  let rows = all.filter((t) => matched.has(t.id));

  if (query.parent === 'none') {
    // The top of the caller's own tree: no parent, or a parent the caller cannot see.
    const visible = new Set(all.map((t) => t.id));
    rows = rows.filter((t) => !t.parent_id || !visible.has(t.parent_id));
  }
  if (given(query.q)) {
    const needle = String(query.q).toLowerCase();
    rows = rows.filter((t) => t.title.toLowerCase().includes(needle) || t.notes_excerpt.toLowerCase().includes(needle));
  }

  rows = orderTasks(rows, all, sort, fctx);
  const limit = Math.min(MAX_LIMIT, Math.max(1, Math.trunc(Number(query.limit)) || DEFAULT_LIMIT));
  const offset = Math.max(0, Math.trunc(Number(query.offset)) || 0);
  return { tasks: rows.slice(offset, offset + limit), total: rows.length };
}

// ---------------------------------------------------------------- calendar

const NO_DUE_DATE = 'Give this task a due date first. Then it can go on the calendar.';

/** A Google Calendar "create event" link for a task. The link itself is built in shared/, so the app makes the same one. */
function calendarUrl(task: Task, origin: string, timezone: string, appName: string): string {
  return googleCalendarUrl(task, origin, timezone, 30, appName) ?? invalid(NO_DUE_DATE);
}

// ---------------------------------------------------------------- the app

export function createApp(deps: AppDeps) {
  const { env } = deps;
  const repo = new Repo(deps.store);
  const verifyGoogle = (credential: string, clientId: string) =>
    deps.verifyGoogle ? deps.verifyGoogle(credential) : verifyGoogleCredential(credential, clientId);
  // The Google client ID comes from the environment, or from the site settings an operator can change
  // without a deploy (POST /setup). The environment wins when both are set.
  const googleClientIdOf = (global: GlobalDoc): string | null => env.googleClientId ?? global.settings.google_client_id ?? null;
  const app = new Hono<{ Variables: Vars }>().basePath(BASE);

  app.onError((err, c) => {
    if (err instanceof OpError) return c.json({ error: { code: err.code, message: err.message } }, err.status as ErrorStatus);
    if (err instanceof HttpError) return c.json({ error: { code: err.code, message: err.message } }, err.status);
    if (err instanceof StoreBusyError) {
      return c.json({ error: { code: 'conflict', message: 'Several changes arrived at once and this one could not be saved. Please try again.' } }, 409);
    }
    console.error('[facet] request failed:', err);
    return c.json({ error: { code: 'internal', message: 'Something went wrong on our side. Please try again.' } }, 500);
  });

  app.notFound((c) => c.json({ error: { code: 'not_found', message: 'There is nothing at that address.' } }, 404));

  // ------------------------------------------------------------ every request

  app.use('*', async (c, next) => {
    c.set('now', deps.now ? deps.now() : new Date());
    // Answers hold private data. Nothing between the server and the person may keep a copy.
    c.header('Cache-Control', 'no-store');
    c.header('X-Content-Type-Options', 'nosniff');

    if (CHANGING.has(c.req.method)) {
      // A request without an API token is a browser's. Browsers attach the session cookie on their own, so
      // make sure the page that sent it is ours, and that the body is JSON (a plain web form cannot send that).
      const fromBrowser = !bearerOf(c.req.header('authorization'));
      if (fromBrowser) {
        const origin = c.req.header('origin');
        if (origin) {
          let originHost = '';
          try {
            originHost = new URL(origin).host;
          } catch {
            // "null" and other unparseable origins are not ours
          }
          if (originHost.toLowerCase() !== new URL(c.req.url).host.toLowerCase()) {
            throw forbidden('This request came from another site, so it was refused.');
          }
        }
      }
      const text = await c.req.text();
      if (text.length > MAX_BODY) throw new HttpError(400, 'bad_request', 'That request is too large.');
      let body: unknown = {};
      if (text.trim() !== '') {
        if (fromBrowser && !isJsonType(c.req.header('content-type'))) {
          throw new HttpError(400, 'bad_request', 'Send the request body as JSON, with the header Content-Type: application/json.');
        }
        try {
          body = JSON.parse(text);
        } catch {
          throw new HttpError(400, 'bad_request', 'The request body is not valid JSON.');
        }
      }
      if (!isRecord(body)) throw new HttpError(400, 'bad_request', 'The request body must be a JSON object.');
      c.set('body', body);
    }
    await next();
  });

  // ------------------------------------------------------------ identity helpers

  const isoNow = (c: Ctx): ISODateTime => c.get('now').toISOString();

  const hasBootstrapSecret = (c: Ctx): boolean => {
    const bearer = bearerOf(c.req.header('authorization'));
    return !!env.bootstrapSecret && !!bearer && safeEqual(bearer, env.bootstrapSecret);
  };

  /** There is one workspace. The first request that needs it creates it, together with the Claude agent. */
  function ensureWorkspace(global: GlobalDoc, now: ISODateTime): Workspace {
    if (global.workspaces.length) return global.workspaces[0];
    const claude: User = { id: newId('u'), email: null, name: 'Claude', avatar_url: null, kind: 'agent', created_at: now };
    const workspace: Workspace = {
      id: newId('ws'),
      name: env.workspaceName,
      allowed_domains: env.allowedDomains.map((d) => d.toLowerCase()),
      timezone: env.timezone,
      week_starts_on: 0,
      members: [{ user_id: claude.id, role: 'member', joined_at: now }],
      created_at: now,
    };
    global.users.push(claude);
    global.workspaces.push(workspace);
    return workspace;
  }

  const refuseDomain = (workspace: Workspace) =>
    forbidden(
      workspace.allowed_domains.length
        ? `${env.appName} is only open to people with an email address at ${workspace.allowed_domains.join(' or ')}.`
        : `${env.appName} is not open to new people right now.`,
    );

  interface Person {
    email: string;
    name: string;
    picture: string | null;
  }

  function personFrom(body: Record<string, unknown>): Person {
    const email = cleanEmail(body.email);
    if (!email) return invalid('Enter a valid email address.');
    const name = typeof body.name === 'string' ? body.name.replace(/\s+/g, ' ').trim().slice(0, 120) : '';
    return { email, name: name || email.split('@')[0], picture: null };
  }

  /** Finds the person, or lets them join. Says which role they joined with, or null when they were already in. */
  function join(global: GlobalDoc, person: Person, now: ISODateTime): { userId: ID; joined: Role | null } {
    const workspace = ensureWorkspace(global, now);
    let user = global.users.find((u) => u.kind === 'human' && u.email === person.email);
    if (user && workspace.members.some((m) => m.user_id === user!.id)) {
      if (person.picture) user.avatar_url = person.picture;
      return { userId: user.id, joined: null };
    }
    if (!workspace.allowed_domains.includes(domainOf(person.email))) throw refuseDomain(workspace);
    if (!user) {
      user = { id: newId('u'), email: person.email, name: person.name, avatar_url: person.picture, kind: 'human', created_at: now };
      global.users.push(user);
    }
    // The first person in owns the workspace.
    const humans = new Set(global.users.filter((u) => u.kind === 'human').map((u) => u.id));
    const role: Role = workspace.members.some((m) => humans.has(m.user_id)) ? 'member' : 'owner';
    workspace.members.push({ user_id: user.id, role, joined_at: now });
    return { userId: user.id, joined: role };
  }

  /** Signs a person in and sets the session cookie. With `linkHash`, the one-time link is used up in the same save. */
  async function startSession(c: Ctx, person: Person, linkHash?: string): Promise<Response> {
    const now = isoNow(c);
    const { global, result } = await repo.updateGlobal((g) => {
      if (linkHash) {
        const link = g.links.find((l) => safeEqual(l.hash, linkHash));
        if (!link) throw unauthenticated('This sign-in link is not valid.');
        if (link.used_at) throw unauthenticated('This sign-in link has already been used. Ask for a new one.');
        if (link.expires_at <= now) throw unauthenticated('This sign-in link has expired. Ask for a new one.');
        if (link.email && link.email !== person.email) throw forbidden('This sign-in link was made for a different email address.');
        const workspace = ensureWorkspace(g, now);
        if (!workspace.allowed_domains.includes(domainOf(person.email))) throw refuseDomain(workspace);
        // A link made without an address lets someone new in. It must not let its holder become a person
        // who already has an account just by typing that person's address; that takes a link made for them.
        const existing = g.users.find((u) => u.kind === 'human' && u.email === person.email);
        if (!link.email && existing && workspace.members.some((m) => m.user_id === existing.id)) {
          throw forbidden('That address already has an account here. A sign-in link for an existing person has to be made for their address.');
        }
        link.used_at = now;
      }
      return join(g, person, now);
    });
    const who = callerFrom(global, result.userId);
    if (!who) throw new Error('A person who just signed in is missing from the workspace.');

    // A site can switch the starter content off, and then its workspace starts empty for everyone who joins.
    if (result.joined && env.starterContent) {
      // Starter content is a nicety. If it fails, the person is still in.
      try {
        const ctx = contextFor(who, c.get('now'), undefined);
        const claudeId = who.users.find((u) => u.kind === 'agent')?.id ?? null;
        const { result: fx } = await repo.updateData(who.workspace.id, (data) => {
          const effects = newEffects();
          if (result.joined === 'owner') seedOwner(data, ctx, effects, { claudeId });
          else seedMember(data, ctx, effects);
          return effects;
        });
        await repo.applyEffects(who.workspace.id, fx, who.user.id, ctx.now);
      } catch (e) {
        console.error('[facet] starter content failed:', e);
      }
    }

    setCookie(c, SESSION_COOKIE, await signSession(who.user.id, env.sessionSecret, env.environment, c.get('now')), {
      httpOnly: true,
      path: '/',
      sameSite: 'Lax',
      secure: env.environment !== 'local',
      maxAge: SESSION_SECONDS,
    });
    return send(c, { user: who.user, role: who.role });
  }

  /** Bearer token first, then the session cookie. Anything else is not signed in. */
  async function identify(c: Ctx): Promise<Caller> {
    const now = c.get('now');
    const bearer = bearerOf(c.req.header('authorization'));
    if (bearer) {
      const global = await repo.global();
      const hash = sha256(bearer);
      const token = bearer.startsWith(TOKEN_PREFIX) ? global.tokens.find((t) => !t.revoked_at && safeEqual(t.hash, hash)) : undefined;
      const who = token ? callerFrom(global, token.user_id) : null;
      if (!token || !who) throw unauthenticated('That API token is not valid. It may have been revoked.');
      if (!token.last_used_at || now.getTime() - Date.parse(token.last_used_at) >= LAST_USED_EVERY_MS) {
        try {
          await repo.updateGlobal((g) => {
            const stored = g.tokens.find((t) => t.id === token.id);
            if (stored) stored.last_used_at = now.toISOString();
          });
        } catch (e) {
          console.error('[facet] could not record token use:', e);
        }
      }
      return who;
    }
    const userId = await readSession(getCookie(c, SESSION_COOKIE), env.sessionSecret, env.environment, now);
    const who = userId ? callerFrom(await repo.global(), userId) : null;
    if (!who) throw unauthenticated('Sign in to continue.');
    return who;
  }

  function contextFor(who: Caller, now: Date, askedToday: unknown): OpContext {
    return {
      actor: who.user,
      role: who.role,
      workspace: who.workspace,
      users: who.users,
      now: now.toISOString(),
      today: isISODate(askedToday) ? askedToday : todayIn(who.workspace.timezone, now),
      newId,
    };
  }

  /** The op context for this request. `today` may be given in the query string or the body. */
  const contextOf = (c: Ctx): OpContext =>
    contextFor(c.get('caller'), c.get('now'), c.req.query('today') ?? (c.get('body') as Record<string, unknown> | undefined)?.today);

  /**
   * Runs a change to the workspace and works out what the caller needs to hear about it.
   *
   * `tasks` is every task the caller can see that the change created or altered, including tasks it touched
   * indirectly (a parent's subtask count, a child's inherited values). `removed` is every task the caller
   * could see before and cannot see now. Both come from comparing the caller's view before and after, so a
   * task the caller may not see can never slip into an answer.
   */
  async function change<R>(c: Ctx, run: (data: WorkspaceData, ctx: OpContext, fx: Effects) => R) {
    const who = c.get('caller');
    const ctx = contextOf(c);
    // This function may run again if someone else saves first, so everything it needs is rebuilt inside.
    const { data, result: done } = await repo.updateData(who.workspace.id, (data) => {
      const before = new Map(visibleTasks(data, who).map((t) => [t.id, JSON.stringify(t)]));
      const fx = newEffects();
      return { before, fx, result: run(data, ctx, fx) };
    });
    const events = await repo.applyEffects(who.workspace.id, done.fx, who.user.id, ctx.now);
    const after = visibleTasks(data, who);
    const visible = new Map(after.map((t) => [t.id, t]));
    return {
      result: done.result,
      data,
      events,
      visible,
      tasks: after.filter((t) => done.fx.touched.has(t.id) || done.before.get(t.id) !== JSON.stringify(t)),
      removed: [...done.before.keys()].filter((id) => !visible.has(id)),
    };
  }

  /** One task, as the caller sees it. 404 when it does not exist or the caller may not see it. */
  async function oneTask(c: Ctx): Promise<{ task: Task; all: Task[]; data: WorkspaceData }> {
    const who = c.get('caller');
    const id = c.req.param('id') ?? '';
    const data = await repo.data(who.workspace.id);
    const all = visibleTasks(data, who);
    const task = all.find((t) => t.id === id);
    if (!task) throw noSuchTask(id);
    return { task, all, data };
  }

  // ------------------------------------------------------------ public

  app.get('/config', async (c) => {
    // The sign-in page needs this answer to draw at all, so a storage hiccup must not take it down:
    // fall back to what the environment says.
    let clientId = env.googleClientId;
    try {
      clientId = googleClientIdOf(await repo.global());
    } catch (e) {
      console.error('[facet] could not read site settings for /config:', e);
    }
    const config: PublicConfig = {
      app_name: env.appName,
      google_client_id: clientId,
      dev_login: env.environment === 'local',
      environment: env.environment,
    };
    return send(c, config);
  });

  // How this site is set up, for an operator holding the bootstrap secret: which environment answered, whether
  // Google sign-in and the starter content are on, and whether anyone has joined yet. A check to run before the
  // first person signs in to a new site.
  app.get('/setup', async (c) => {
    if (!hasBootstrapSecret(c)) throw unauthenticated('Reading the site setup needs the bootstrap secret.');
    const global = await repo.global();
    const workspace = global.workspaces[0] ?? null;
    const humans = new Set(global.users.filter((u) => u.kind === 'human').map((u) => u.id));
    const people = workspace ? workspace.members.filter((m) => humans.has(m.user_id)) : [];
    const setup: SiteSetup = {
      app_name: env.appName,
      environment: env.environment,
      google_client_id: googleClientIdOf(global),
      starter_content: env.starterContent,
      workspace: workspace && {
        name: workspace.name,
        allowed_domains: workspace.allowed_domains,
        people: people.length,
        has_owner: people.some((m) => m.role === 'owner'),
        agents: workspace.members.length - people.length,
      },
    };
    return send(c, setup);
  });

  // Site settings an operator changes with the bootstrap secret. Today that is one thing: switching Google
  // sign-in on or off by giving or clearing the Google client ID.
  app.post('/setup', async (c) => {
    if (!hasBootstrapSecret(c)) throw unauthenticated('Changing the site setup needs the bootstrap secret.');
    const raw = c.get('body').google_client_id;
    if (raw === undefined) return invalid('Send { "google_client_id": "…" }, or an empty value to switch Google sign-in off.');
    const id = typeof raw === 'string' ? raw.trim() : '';
    if (raw !== null && typeof raw !== 'string') return invalid('google_client_id must be text.');
    if (id && !/^[0-9]+-[a-z0-9]+\.apps\.googleusercontent\.com$/.test(id)) {
      return invalid('That does not look like a Google client ID. It ends in .apps.googleusercontent.com.');
    }
    const { global } = await repo.updateGlobal((g) => {
      g.settings.google_client_id = id || null;
    });
    return send(c, { google_client_id: googleClientIdOf(global) });
  });

  app.get('/guide', (c) =>
    c.body(guide({ origin: new URL(c.req.url).origin, appName: env.appName }), 200, { 'Content-Type': 'text/markdown; charset=utf-8' }),
  );

  app.post('/auth/google', async (c) => {
    const clientId = googleClientIdOf(await repo.global());
    if (!clientId) throw noSuchRoute();
    const credential = c.get('body').credential;
    if (typeof credential !== 'string' || !credential) return invalid('Send the Google credential as { "credential": "…" }.');
    let profile: GoogleProfile;
    try {
      profile = await verifyGoogle(credential, clientId);
    } catch {
      throw unauthenticated('Google could not confirm that sign-in. Please try again.');
    }
    const email = cleanEmail(profile.email);
    if (!email) throw unauthenticated('Google could not confirm that sign-in. Please try again.');
    if (profile.email_verified !== true) throw forbidden('Google has not verified that email address, so it cannot be used to sign in.');
    // A Google Workspace account carries its organisation's domain in `hd`. A personal Google account has
    // none, even one opened with a work address, so this admits only accounts the organisation controls.
    if (!profile.hd || profile.hd.toLowerCase() !== domainOf(email)) throw forbidden('Sign in with your work Google account.');
    const name = profile.name.replace(/\s+/g, ' ').trim().slice(0, 120) || email.split('@')[0];
    return startSession(c, { email, name, picture: profile.picture });
  });

  // Signing in by typing any address is for a developer's own machine only.
  app.post('/auth/dev', async (c) => {
    if (env.environment !== 'local') throw noSuchRoute();
    return startSession(c, personFrom(c.get('body')));
  });

  app.post('/auth/link', async (c) => {
    const body = c.get('body');
    if (typeof body.token !== 'string' || !body.token) return invalid('This sign-in link is missing its token.');
    return startSession(c, personFrom(body), sha256(body.token));
  });

  app.post('/auth/logout', (c) => {
    deleteCookie(c, SESSION_COOKIE, { path: '/', httpOnly: true, sameSite: 'Lax', secure: env.environment !== 'local' });
    return send(c, { ok: true });
  });

  app.post('/auth/links', async (c) => {
    if (!hasBootstrapSecret(c)) throw unauthenticated('Making a sign-in link needs the bootstrap secret.');
    const body = c.get('body');
    const now = c.get('now');
    // Optional: tie the link to one address, so whoever holds it cannot sign in as somebody else.
    const email = given(body.email) ? cleanEmail(body.email) : null;
    if (given(body.email) && !email) invalid('Enter a valid email address, or leave email out.');
    const fresh = newLinkToken();
    const expires_at = new Date(now.getTime() + LINK_HOURS * 60 * 60 * 1000).toISOString();
    await repo.updateGlobal((g) => {
      const workspace = ensureWorkspace(g, now.toISOString());
      if (email && !workspace.allowed_domains.includes(domainOf(email))) throw refuseDomain(workspace);
      // Links that ran out a month ago are of no further use.
      const cutoff = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000).toISOString();
      g.links = g.links.filter((l) => l.expires_at > cutoff);
      g.links.push({ id: newId('lnk'), hash: fresh.hash, created_at: now.toISOString(), expires_at, used_at: null, ...(email ? { email } : {}) });
    });
    return send(c, { token: fresh.token, path: `/welcome?token=${fresh.token}`, expires_at });
  });

  // ------------------------------------------------------------ everything below needs a caller

  app.use('*', async (c, next) => {
    // The bootstrap secret may make an agent's token before any person exists. It opens nothing else.
    if (c.req.method === 'POST' && c.req.path === `${BASE}/tokens` && hasBootstrapSecret(c)) {
      c.set('bootstrap', true);
      return next();
    }
    c.set('caller', await identify(c));
    await next();
  });

  // ------------------------------------------------------------ tokens

  app.post('/tokens', async (c) => {
    const body = c.get('body');
    const name = typeof body.name === 'string' ? body.name.replace(/\s+/g, ' ').trim().slice(0, 80) : '';
    if (!name) return invalid('A token needs a name, so it can be recognised later.');
    const as = body.as;
    const bootstrap = c.get('bootstrap') === true;
    const who = bootstrap ? null : c.get('caller');
    const fresh = newApiToken();
    const now = isoNow(c);

    const { result } = await repo.updateGlobal((g) => {
      const workspace = ensureWorkspace(g, now);
      const members = new Set(workspace.members.map((m) => m.user_id));
      const agent =
        typeof as === 'string'
          ? g.users.find((u) => u.kind === 'agent' && members.has(u.id) && (u.id === as || u.name.toLowerCase() === as.trim().toLowerCase()))
          : undefined;
      let userId: ID;
      if (!who) {
        if (!agent) throw forbidden('The bootstrap secret can only make a token for an agent. Send { "name": "…", "as": "claude" }.');
        userId = agent.id;
      } else if (!given(as) || as === 'me' || as === '@me' || as === who.user.id) {
        userId = who.user.id;
      } else {
        if (!agent) throw forbidden('A token is for yourself, or for an agent such as "claude". It cannot be for another person.');
        if (who.role !== 'owner') throw forbidden('Only the workspace owner can make a token for an agent.');
        userId = agent.id;
      }
      const stored: StoredToken = {
        id: newId('tok'),
        user_id: userId,
        name,
        prefix: fresh.prefix,
        created_by: who ? who.user.id : 'bootstrap',
        created_at: now,
        last_used_at: null,
        revoked_at: null,
        hash: fresh.hash,
      };
      g.tokens.push(stored);
      return publicToken(stored);
    });
    // The only time the token itself is ever sent.
    return send(c, { token: fresh.token, api_token: result });
  });

  /** A person manages their own tokens. The workspace owner also manages the agents' tokens. */
  const mayManageToken = (who: Caller, token: StoredToken) =>
    token.user_id === who.user.id || (who.role === 'owner' && who.users.some((u) => u.id === token.user_id && u.kind === 'agent'));

  app.get('/tokens', async (c) => {
    const who = c.get('caller');
    const global = await repo.global();
    return send(c, { tokens: global.tokens.filter((t) => !t.revoked_at && mayManageToken(who, t)).map(publicToken) });
  });

  app.delete('/tokens/:id', async (c) => {
    const who = c.get('caller');
    const id = c.req.param('id');
    await repo.updateGlobal((g) => {
      const token = g.tokens.find((t) => t.id === id && !t.revoked_at && mayManageToken(who, t));
      if (!token) throw new OpError('not_found', 'That token does not exist.');
      token.revoked_at = isoNow(c);
    });
    return send(c, { removed: [id] });
  });

  // ------------------------------------------------------------ agents

  /** An agent's name: one line, 1 to 80 characters, and not the name of anyone else in the workspace. */
  function agentName(raw: unknown, users: User[], self?: ID): string {
    const name = typeof raw === 'string' ? raw.replace(/\s+/g, ' ').trim() : '';
    if (!name) invalid('An agent needs a name.');
    if (name.length > 80) invalid('An agent\'s name can be at most 80 characters.');
    if (/^(me|@me)$/i.test(name)) invalid(`"${name}" is a reserved word. Pick another name.`);
    // Tasks and tokens accept a member's name in place of an id, so two members cannot share one.
    if (users.some((u) => u.id !== self && u.name.toLowerCase() === name.toLowerCase())) invalid(`Someone in the workspace is already called "${name}".`);
    return name;
  }

  /** The workspace owner adds an agent: a member that works through the API and cannot sign in. */
  app.post('/agents', async (c) => {
    const who = c.get('caller');
    if (who.role !== 'owner') throw forbidden('Only the workspace owner can add an agent.');
    const now = isoNow(c);
    const { result, global } = await repo.updateGlobal((g) => {
      const workspace = g.workspaces.find((w) => w.id === who.workspace.id)!;
      const memberIds = new Set(workspace.members.map((m) => m.user_id));
      const name = agentName(c.get('body').name, g.users.filter((u) => memberIds.has(u.id)));
      const agent: User = { id: newId('u'), email: null, name, avatar_url: null, kind: 'agent', created_at: now };
      g.users.push(agent);
      workspace.members.push({ user_id: agent.id, role: 'member', joined_at: now });
      return agent;
    });
    const after = callerFrom(global, who.user.id)!;
    return send(c, { agent: result, users: after.users, workspace: after.workspace });
  });

  /** The workspace owner renames an agent. */
  app.patch('/agents/:id', async (c) => {
    const who = c.get('caller');
    if (who.role !== 'owner') throw forbidden('Only the workspace owner can rename an agent.');
    const id = c.req.param('id');
    const { result, global } = await repo.updateGlobal((g) => {
      const workspace = g.workspaces.find((w) => w.id === who.workspace.id)!;
      const memberIds = new Set(workspace.members.map((m) => m.user_id));
      const agent = g.users.find((u) => u.id === id && u.kind === 'agent' && memberIds.has(u.id));
      if (!agent) throw new OpError('not_found', 'That agent does not exist.');
      agent.name = agentName(c.get('body').name, g.users.filter((u) => memberIds.has(u.id)), agent.id);
      return agent;
    });
    const after = callerFrom(global, who.user.id)!;
    return send(c, { agent: result, users: after.users, workspace: after.workspace });
  });

  // ------------------------------------------------------------ me, people, workspace

  app.get('/bootstrap', async (c) => {
    const who = c.get('caller');
    const ctx = contextOf(c);
    const data = await repo.data(who.workspace.id);
    const out: Bootstrap = {
      me: who.user,
      role: who.role,
      workspace: who.workspace,
      users: who.users,
      properties: [...data.properties].sort((a, b) => a.position - b.position),
      templates: projectTemplates(data, who.user.id),
      views: projectViews(data, who.user.id, who.user.kind),
      tasks: visibleTasks(data, who),
      today: ctx.today,
      server_time: ctx.now,
    };
    return send(c, out);
  });

  app.get('/me', (c) => send(c, { me: c.get('caller').user, role: c.get('caller').role }));

  app.patch('/me', async (c) => {
    const who = c.get('caller');
    const raw = c.get('body').name;
    const name = typeof raw === 'string' ? raw.replace(/\s+/g, ' ').trim() : '';
    if (!name) return invalid('Enter a name.');
    if (name.length > 120) return invalid('A name can be at most 120 characters.');
    const { global } = await repo.updateGlobal((g) => {
      const user = g.users.find((u) => u.id === who.user.id);
      if (user) user.name = name;
    });
    return send(c, { me: global.users.find((u) => u.id === who.user.id), role: who.role });
  });

  app.get('/users', (c) => send(c, { users: c.get('caller').users }));

  app.patch('/workspace', async (c) => {
    const who = c.get('caller');
    if (who.role !== 'owner') throw forbidden('Only the workspace owner can change workspace settings.');
    const body = c.get('body');
    const patch: Partial<Pick<Workspace, 'name' | 'timezone' | 'week_starts_on' | 'allowed_domains'>> = {};
    if (body.name !== undefined) {
      const name = typeof body.name === 'string' ? body.name.replace(/\s+/g, ' ').trim() : '';
      if (!name || name.length > 120) return invalid('A workspace name is 1 to 120 characters.');
      patch.name = name;
    }
    if (body.timezone !== undefined) {
      try {
        new Intl.DateTimeFormat('en-US', { timeZone: String(body.timezone) });
      } catch {
        return invalid(`"${String(body.timezone)}" is not a time zone. Use a name like America/Chicago.`);
      }
      patch.timezone = String(body.timezone);
    }
    if (body.week_starts_on !== undefined) {
      if (body.week_starts_on !== 0 && body.week_starts_on !== 1) return invalid('week_starts_on is 0 for Sunday or 1 for Monday.');
      patch.week_starts_on = body.week_starts_on;
    }
    if (body.allowed_domains !== undefined) {
      const domains = Array.isArray(body.allowed_domains) ? body.allowed_domains.map(cleanDomain) : [null];
      if (domains.some((d) => !d)) return invalid('allowed_domains must be a list of domains such as "example.com".');
      patch.allowed_domains = [...new Set(domains as string[])];
    }
    const { global } = await repo.updateGlobal((g) => {
      const workspace = g.workspaces.find((w) => w.id === who.workspace.id);
      if (workspace) Object.assign(workspace, patch);
    });
    return send(c, { workspace: global.workspaces.find((w) => w.id === who.workspace.id) });
  });

  app.get('/export', async (c) => {
    const who = c.get('caller');
    const data = await repo.data(who.workspace.id);
    const tasks = visibleTasks(data, who);
    // Notes are stored one record per task. Fetch them a few at a time.
    const notes: Record<ID, string> = {};
    const withNotes = tasks.filter((t) => t.notes_length > 0);
    let next = 0;
    const worker = async () => {
      while (next < withNotes.length) {
        const task = withNotes[next++];
        notes[task.id] = await repo.notes(who.workspace.id, task.id);
      }
    };
    await Promise.all(Array.from({ length: Math.min(12, withNotes.length) }, worker));
    return send(c, {
      app: env.appName,
      exported_at: isoNow(c),
      me: who.user,
      role: who.role,
      workspace: who.workspace,
      users: who.users,
      properties: [...data.properties].sort((a, b) => a.position - b.position),
      templates: projectTemplates(data, who.user.id),
      views: projectViews(data, who.user.id, who.user.kind),
      tasks,
      notes,
    });
  });

  // ------------------------------------------------------------ tasks: reading

  app.get('/tasks', async (c) => {
    const who = c.get('caller');
    const q = (name: string) => c.req.query(name);
    const data = await repo.data(who.workspace.id);
    return send(c, runQuery(data, who, contextOf(c), {
      view: q('view') ?? q('view_id'),
      filter: q('filter'),
      q: q('q'),
      status: q('status'),
      assignee: q('assignee'),
      parent: q('parent'),
      ancestor: q('ancestor'),
      due: q('due'),
      include_closed: q('include_closed'),
      sort: q('sort'),
      limit: q('limit'),
      offset: q('offset'),
    }));
  });

  app.post('/tasks/query', async (c) => {
    const who = c.get('caller');
    const body = c.get('body');
    const data = await repo.data(who.workspace.id);
    return send(c, runQuery(data, who, contextOf(c), {
      view: body.view_id ?? body.view,
      filter: body.filter,
      q: body.q,
      status: body.status,
      assignee: body.assignee,
      parent: body.parent,
      ancestor: body.ancestor,
      due: body.due,
      include_closed: body.include_closed,
      sort: body.sort,
      limit: body.limit,
      offset: body.offset,
    }));
  });

  app.get('/tasks/:id', async (c) => {
    const { task, all } = await oneTask(c);
    const byId = new Map(all.map((t) => [t.id, t]));
    return send(c, {
      task,
      notes: await repo.notes(c.get('caller').workspace.id, task.id),
      children: all.filter((t) => t.parent_id === task.id).sort(byPosition),
      // Ancestors the caller cannot see are left out; `task.path` still lists their ids, without titles.
      ancestors: task.path.map((p) => byId.get(p.id)).filter((t): t is Task => !!t),
    });
  });

  app.get('/tasks/:id/notes', async (c) => {
    const { task } = await oneTask(c);
    return send(c, { notes: await repo.notes(c.get('caller').workspace.id, task.id) });
  });

  app.get('/tasks/:id/events', async (c) => {
    const { task } = await oneTask(c);
    return send(c, { events: await repo.events(c.get('caller').workspace.id, task.id) });
  });

  app.get('/tasks/:id/calendar', async (c) => {
    const { task } = await oneTask(c);
    return send(c, { url: calendarUrl(task, new URL(c.req.url).origin, c.get('caller').workspace.timezone, env.appName) });
  });

  app.get('/trash', async (c) => {
    const who = c.get('caller');
    const data = await repo.data(who.workspace.id);
    return send(c, { tasks: trashRoots(data, who.user.id, who.role, treeOf(who)) });
  });

  // ------------------------------------------------------------ tasks: changing

  app.post('/tasks', async (c) => {
    const input = taskInput(c.get('body'));
    const out = await change(c, (data, ctx, fx) => createTask(data, ctx, fx, input).id);
    return send(c, { task: out.visible.get(out.result) ?? null, tasks: out.tasks, removed: out.removed }, 201);
  });

  app.patch('/tasks/:id', async (c) => {
    const id = c.req.param('id');
    const body = c.get('body');
    const patch = taskPatch(body);
    const out = await change(c, (data, ctx, fx) => {
      const { task, spawned, next_due } = updateTask(data, ctx, fx, id, patch);
      // A PATCH does not move a task. Say so, rather than leave the caller thinking it did.
      if (body.parent_id !== undefined && body.parent_id !== task.parent_id) invalid(`To move a task, use POST ${BASE}/tasks/${id}/move.`);
      return { spawned: spawned?.id ?? null, next_due };
    });
    return send(c, {
      task: out.visible.get(id) ?? null,
      spawned: out.result.spawned ? out.visible.get(out.result.spawned) ?? null : null,
      next_due: out.result.next_due,
      tasks: out.tasks,
      removed: out.removed,
    });
  });

  app.post('/tasks/:id/move', async (c) => {
    const id = c.req.param('id');
    const input = c.get('body') as MoveInput;
    const out = await change(c, (data, ctx, fx) => void moveTask(data, ctx, fx, id, input));
    return send(c, { task: out.visible.get(id) ?? null, tasks: out.tasks, removed: out.removed });
  });

  app.post('/tasks/:id/duplicate', async (c) => {
    const id = c.req.param('id');
    const body = c.get('body');
    textField(body, 'title');
    const out = await change(c, (data, ctx, fx) => duplicateTask(data, ctx, fx, id, body as DuplicateInput).id);
    return send(c, { task: out.visible.get(out.result) ?? null, tasks: out.tasks, removed: out.removed }, 201);
  });

  app.delete('/tasks/:id', async (c) => {
    const id = c.req.param('id');
    const out = await change(c, (data, ctx, fx) => void deleteTask(data, ctx, fx, id));
    return send(c, { removed: out.removed, tasks: out.tasks });
  });

  app.post('/tasks/:id/restore', async (c) => {
    const id = c.req.param('id');
    const out = await change(c, (data, ctx, fx) => void restoreTask(data, ctx, fx, id));
    return send(c, { task: out.visible.get(id) ?? null, tasks: out.tasks, removed: out.removed });
  });

  app.delete('/tasks/:id/purge', async (c) => {
    const id = c.req.param('id');
    const who = c.get('caller');
    const out = await change(c, (data, ctx, fx) => {
      // Trashed tasks are in nobody's ordinary view, so say which of the purged ones were in this caller's trash.
      const mine = new Set(trashFor(data, who.user.id, who.role, treeOf(who)).map((t) => t.id));
      return purgeTask(data, ctx, fx, id).filter((gone) => mine.has(gone));
    });
    return send(c, { removed: out.result });
  });

  app.post('/tasks/:id/comments', async (c) => {
    const id = c.req.param('id');
    const raw = c.get('body').body;
    const text = typeof raw === 'string' ? raw.trim() : '';
    if (!text) return invalid('A comment needs some text.');
    if (text.length > MAX_COMMENT) return invalid(`A comment can be at most ${MAX_COMMENT.toLocaleString('en-US')} characters.`);
    const out = await change(c, (data, ctx, fx) => {
      noteComment(data, ctx, fx, id);
      fx.events.push({ task_id: id, type: 'comment', body: text });
    });
    // The comment's text lives in the activity record. If that did not save, the comment did not happen.
    const event = out.events.find((e) => e.task_id === id && e.type === 'comment');
    if (!event) throw new HttpError(500, 'internal', 'The comment could not be saved. Please try again.');
    return send(c, { event, task: out.visible.get(id) ?? null, tasks: out.tasks }, 201);
  });

  app.post('/tasks/:id/calendar', async (c) => {
    const id = c.req.param('id');
    const who = c.get('caller');
    const origin = new URL(c.req.url).origin;
    const out = await change(c, (data, ctx, fx) => {
      const { task } = updateTask(data, ctx, fx, id, { calendar_sent: true });
      // Thrown after the visibility check above, so a task the caller cannot see still answers "no such task".
      if (!task.due_date) invalid(NO_DUE_DATE);
    });
    const task = out.visible.get(id);
    if (!task) throw noSuchTask(id);
    return send(c, { url: calendarUrl(task, origin, who.workspace.timezone, env.appName), task, tasks: out.tasks });
  });

  // ------------------------------------------------------------ properties

  const sortedProperties = (data: WorkspaceData) => [...data.properties].sort((a, b) => a.position - b.position);

  app.get('/properties', async (c) => send(c, { properties: sortedProperties(await repo.data(c.get('caller').workspace.id)) }));

  app.post('/properties', async (c) => {
    const input = propertyInput(c.get('body'));
    const ctx = contextOf(c);
    const { result } = await repo.updateData(c.get('caller').workspace.id, (data) => createProperty(data, ctx, input));
    return send(c, { property: result });
  });

  app.patch('/properties/:id', async (c) => {
    const id = c.req.param('id');
    const input = propertyInput(c.get('body'));
    const out = await change(c, (data, ctx, fx) => updateProperty(data, ctx, fx, id, input));
    return send(c, { property: out.result, tasks: out.tasks });
  });

  app.delete('/properties/:id', async (c) => {
    const id = c.req.param('id');
    const out = await change(c, (data, ctx, fx) => deleteProperty(data, ctx, fx, id));
    return send(c, { tasks: out.tasks });
  });

  // ------------------------------------------------------------ views

  /** A view as its reader sees it: one shared without its parent carries the filters it inherits. */
  const viewFor = (data: WorkspaceData, who: Caller, id: ID): ViewOut | null =>
    projectViews(data, who.user.id, who.user.kind).find((v) => v.id === id) ?? null;

  app.get('/views', async (c) => {
    const who = c.get('caller');
    return send(c, { views: projectViews(await repo.data(who.workspace.id), who.user.id, who.user.kind) });
  });

  app.post('/views', async (c) => {
    const who = c.get('caller');
    const input = viewInput(c.get('body'));
    const ctx = contextOf(c);
    const { data, result } = await repo.updateData(who.workspace.id, (d) => createView(d, ctx, input).id);
    return send(c, { view: viewFor(data, who, result) });
  });

  app.patch('/views/:id', async (c) => {
    const who = c.get('caller');
    const id = c.req.param('id');
    const input = viewInput(c.get('body'));
    const ctx = contextOf(c);
    const { data } = await repo.updateData(who.workspace.id, (d) => void updateView(d, ctx, id, input));
    return send(c, { view: viewFor(data, who, id) });
  });

  app.post('/views/:id/duplicate', async (c) => {
    const who = c.get('caller');
    const id = c.req.param('id');
    const ctx = contextOf(c);
    const { data, result } = await repo.updateData(who.workspace.id, (d) => duplicateView(d, ctx, id).id);
    return send(c, { view: viewFor(data, who, result) });
  });

  app.delete('/views/:id', async (c) => {
    const id = c.req.param('id');
    const ctx = contextOf(c);
    const { result } = await repo.updateData(c.get('caller').workspace.id, (d) => deleteView(d, ctx, id));
    return send(c, { removed: result });
  });

  app.get('/views/:id/tasks', async (c) => {
    const who = c.get('caller');
    const id = c.req.param('id');
    const ctx = contextOf(c);
    const data = await repo.data(who.workspace.id);
    const views = projectViews(data, who.user.id, who.user.kind);
    const view = views.find((v) => v.id === id);
    if (!view) throw new OpError('not_found', 'That view does not exist.');
    // A shared view is a shared lens: it is applied to the reader's own tasks, never the owner's.
    const all = visibleTasks(data, who);
    const fctx = filterContext(data, who, ctx.today);
    const { matched, context } = evaluateView(all, view.config, resolveViewFilter(view, views), fctx);
    return send(c, {
      view,
      tasks: orderTasks(all.filter((t) => matched.has(t.id)), all, view.config.sort, fctx),
      // Ancestors shown for context in tree mode. One the reader cannot see is not in `all`, so it drops out here.
      context: outlineOrder(all.filter((t) => context.has(t.id)), all),
    });
  });

  // ------------------------------------------------------------ templates

  app.get('/templates', async (c) => {
    const who = c.get('caller');
    return send(c, { templates: projectTemplates(await repo.data(who.workspace.id), who.user.id) });
  });

  app.post('/templates', async (c) => {
    const who = c.get('caller');
    const input = templateInput(c.get('body'));
    const ctx = contextOf(c);
    const { data, result } = await repo.updateData(who.workspace.id, (d) => createTemplate(d, ctx, input).id);
    return send(c, { template: projectTemplates(data, who.user.id).find((t) => t.id === result) ?? null });
  });

  app.patch('/templates/:id', async (c) => {
    const who = c.get('caller');
    const id = c.req.param('id');
    const input = templateInput(c.get('body'));
    const ctx = contextOf(c);
    const { data } = await repo.updateData(who.workspace.id, (d) => void updateTemplate(d, ctx, id, input));
    return send(c, { template: projectTemplates(data, who.user.id).find((t) => t.id === id) ?? null });
  });

  app.delete('/templates/:id', async (c) => {
    const who = c.get('caller');
    const id = c.req.param('id');
    const ctx = contextOf(c);
    const { result } = await repo.updateData(who.workspace.id, (d) => {
      // A folder may hold templates the caller cannot see. They go with it, but their ids are not reported.
      const seen = new Set(projectTemplates(d, who.user.id).map((t) => t.id));
      return deleteTemplate(d, ctx, id).filter((gone) => seen.has(gone));
    });
    return send(c, { removed: result });
  });

  // ------------------------------------------------------------ other

  app.post('/samples/clear', async (c) => {
    const out = await change(c, (data, ctx, fx) => clearSamples(data, ctx, fx));
    return send(c, { cleared: out.result, removed: out.removed, tasks: out.tasks });
  });

  return app;
}
