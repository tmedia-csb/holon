// The app's data. It holds what the server last said, plus any changes still on their way there.
// What the screen shows = the server's data with those pending changes replayed on top, using the same
// rule functions the server runs. So a change appears at once, and the server's answer replaces the guess.
import { DEFAULT_APP_NAME } from '@shared/brand';
import { useSyncExternalStore } from 'react';
import type { Bootstrap, ID, PropertyDef, PublicConfig, Task, TaskInput, Template, User } from '@shared/types';
import { byPosition, materialize } from '@shared/tree';
import { humanMemberIds, newEffects, type Effects, type OpContext, type ViewOut } from '@shared/ops';
import type { FilterContext } from '@shared/filter';
import { newId } from '@shared/ids';
import { api, ApiError } from './api';
import { toast } from './toast';

export type Data = Omit<Bootstrap, 'tasks' | 'views'> & { tasks: TaskInput[]; views: ViewOut[] };

export interface AppState {
  phase: 'boot' | 'signed_out' | 'ready' | 'error';
  config: PublicConfig | null;
  data: Data | null;
  error: string | null;
  /** Changes sent and not yet confirmed. */
  pending: number;
}

const pad = (n: number) => String(n).padStart(2, '0');
/** Today's date on this device. */
export const localToday = () => {
  const d = new Date();
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
};

let state: AppState = { phase: 'boot', config: null, data: null, error: null, pending: 0 };
let server: Data | null = null;

type Optimistic = (d: Data, ctx: OpContext, fx: Effects) => void;
interface Pending { id: number; optimistic?: Optimistic }
let pending: Pending[] = [];
let chain: Promise<unknown> = Promise.resolve();
let seq = 0;

const listeners = new Set<() => void>();
function publish(next: Partial<AppState>) {
  state = { ...state, ...next };
  listeners.forEach((l) => l());
}

export const getState = () => state;
export const getData = () => state.data;
/** The name this site goes by. */
export const getAppName = () => state.config?.app_name ?? DEFAULT_APP_NAME;

export function clientCtx(d: Data): OpContext {
  return { actor: d.me, role: d.role, workspace: d.workspace, users: d.users, now: new Date().toISOString(), today: localToday(), newId };
}

function recompute() {
  if (!server) return;
  let display: Data = server;
  const ops = pending.filter((p) => p.optimistic);
  if (ops.length) {
    display = structuredClone(server);
    for (const p of ops) {
      try {
        p.optimistic!(display, clientCtx(display), newEffects());
      } catch {
        // The server will refuse it too, and its message is the one shown.
      }
    }
  }
  if (display.today !== localToday()) display = { ...display, today: localToday() };
  publish({ data: display, pending: pending.length });
}

const fromBootstrap = (b: Bootstrap): Data => ({ ...b, tasks: b.tasks as TaskInput[], views: b.views as ViewOut[] });

export async function load(): Promise<void> {
  try {
    const b = await api.bootstrap(localToday());
    server = fromBootstrap(b);
    pending = [];
    // Data first, then the phase, so no screen ever sees "ready" without data.
    recompute();
    publish({ phase: 'ready', error: null });
  } catch (e) {
    if (e instanceof ApiError && e.status === 401) publish({ phase: 'signed_out', data: null });
    else publish({ phase: 'error', error: (e as Error).message });
  }
}

export async function boot(): Promise<void> {
  try {
    const config = await api.config();
    document.title = config.app_name;
    publish({ config });
  } catch (e) {
    publish({ phase: 'error', error: (e as Error).message });
    return;
  }
  await load();
}

/** Picks up changes made elsewhere: by another person, or by Claude through the API. */
export async function refresh(): Promise<void> {
  if (state.phase !== 'ready' || pending.length) return;
  try {
    const b = await api.bootstrap(localToday());
    if (pending.length) return; // a change started meanwhile; its own answer will bring the data up to date
    server = fromBootstrap(b);
    recompute();
  } catch (e) {
    if (e instanceof ApiError && e.status === 401) publish({ phase: 'signed_out', data: null });
  }
}

export async function signOut() {
  try {
    await api.signOut();
  } finally {
    server = null;
    pending = [];
    publish({ phase: 'signed_out', data: null });
  }
}

const upsert = <T extends { id: ID }>(list: T[], incoming: T[]): T[] => {
  if (!incoming.length) return list;
  const map = new Map(list.map((x) => [x.id, x]));
  for (const item of incoming) map.set(item.id, item);
  return [...map.values()];
};

/** Folds a server answer into the data. Every answer uses the same field names, so one function covers them all. */
export function mergeResponse(d: Data, r: any): Data {
  if (!r || typeof r !== 'object') return d;
  const tasksIn: TaskInput[] = [...(r.tasks ?? []), ...(r.task ? [r.task] : []), ...(r.spawned ? [r.spawned] : [])];
  let tasks = upsert(d.tasks, tasksIn);
  let views = r.view ? upsert(d.views, [r.view as ViewOut]) : d.views;
  let templates = r.template ? upsert(d.templates, [r.template as Template]) : d.templates;
  const properties = r.property ? upsert(d.properties, [r.property as PropertyDef]) : d.properties;
  if (Array.isArray(r.removed) && r.removed.length) {
    const gone = new Set<ID>(r.removed);
    tasks = tasks.filter((t) => !gone.has(t.id));
    views = views.filter((v) => !gone.has(v.id));
    templates = templates.filter((t) => !gone.has(t.id));
  }
  return { ...d, tasks, views, templates, properties, workspace: r.workspace ?? d.workspace, me: r.me ?? d.me, users: Array.isArray(r.users) ? r.users : d.users };
}

export interface Change<R> {
  /** Applies the change to the on-screen copy straight away. */
  optimistic?: Optimistic;
  request: () => Promise<R>;
  merge?: (d: Data, r: R) => Data;
  /** Do not show the error; the caller will. */
  silent?: boolean;
}

/** Sends a change. Changes go to the server one at a time, in the order they were made. */
export function dispatch<R>(change: Change<R>): Promise<R> {
  const entry: Pending = { id: ++seq, optimistic: change.optimistic };
  pending.push(entry);
  recompute();
  const run = async (): Promise<R> => {
    try {
      const r = await change.request();
      if (server) server = (change.merge ?? mergeResponse)(server, r);
      return r;
    } catch (e) {
      if (e instanceof ApiError && e.status === 401) publish({ phase: 'signed_out', data: null });
      else if (!change.silent) toast.error((e as Error).message);
      throw e;
    } finally {
      pending = pending.filter((p) => p !== entry);
      recompute();
    }
  };
  const p = chain.then(run, run);
  chain = p.catch(() => undefined);
  return p;
}

// ---------------------------------------------------------------- derived data

export interface Derived {
  /** Live tasks, with computed fields. */
  tasks: Task[];
  byId: Map<ID, Task>;
  /** Children in display order. Key null = top level, plus tasks whose parent you cannot see. */
  children: Map<ID | null, Task[]>;
  /** Each task's place in the whole outline, read top to bottom. */
  rank: Map<ID, number>;
  props: Map<ID, PropertyDef>;
  propList: PropertyDef[];
  users: Map<ID, User>;
  members: User[];
  humans: User[];
  agents: User[];
  views: Map<ID, ViewOut>;
  viewChildren: Map<ID | null, ViewOut[]>;
  templateChildren: Map<ID | null, Template[]>;
  fctx: FilterContext;
}

const cache = new WeakMap<Data, Derived>();

export function derive(d: Data): Derived {
  const hit = cache.get(d);
  if (hit) return hit;

  const users = new Map(d.users.map((u) => [u.id, u]));
  const memberIds = new Set(d.workspace.members.map((m) => m.user_id));
  // One list, by name, with the person looking at it first. People and agents are not sorted apart.
  const members = d.users.filter((u) => memberIds.has(u.id)).sort((a, b) => (a.id === d.me.id ? -1 : b.id === d.me.id ? 1 : a.name.localeCompare(b.name)));

  const live = d.tasks.filter((t) => !t.deleted_at);
  const tasks = materialize(live, { humanMemberIds: humanMemberIds(d.workspace, d.users) });
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const children = new Map<ID | null, Task[]>();
  for (const t of tasks) {
    const key = t.parent_id && byId.has(t.parent_id) ? t.parent_id : null;
    let list = children.get(key);
    if (!list) children.set(key, (list = []));
    list.push(t);
  }
  for (const list of children.values()) list.sort(byPosition);

  // Where each task falls when the whole tree is read top to bottom. "Manual" order in a flat list follows it.
  const rank = new Map<ID, number>();
  const walk = (parent: ID | null) => {
    for (const t of children.get(parent) ?? []) {
      rank.set(t.id, rank.size);
      walk(t.id);
    }
  };
  walk(null);

  const propList = [...d.properties].sort((a, b) => a.position - b.position);
  const props = new Map(propList.map((p) => [p.id, p]));

  const views = new Map(d.views.map((v) => [v.id, v]));
  const viewChildren = new Map<ID | null, ViewOut[]>();
  for (const v of d.views) {
    const key = v.parent_id && views.has(v.parent_id) ? v.parent_id : null;
    let list = viewChildren.get(key);
    if (!list) viewChildren.set(key, (list = []));
    list.push(v);
  }
  for (const list of viewChildren.values()) list.sort((a, b) => a.position - b.position || a.created_at.localeCompare(b.created_at));

  const tplIds = new Set(d.templates.map((t) => t.id));
  const templateChildren = new Map<ID | null, Template[]>();
  for (const t of d.templates) {
    const key = t.parent_id && tplIds.has(t.parent_id) ? t.parent_id : null;
    let list = templateChildren.get(key);
    if (!list) templateChildren.set(key, (list = []));
    list.push(t);
  }
  for (const list of templateChildren.values()) list.sort((a, b) => a.position - b.position || a.created_at.localeCompare(b.created_at));

  const out: Derived = {
    tasks, byId, children, rank, props, propList, users, members,
    humans: members.filter((u) => u.kind === 'human'),
    agents: members.filter((u) => u.kind === 'agent'),
    views, viewChildren, templateChildren,
    fctx: { me: d.me.id, today: d.today, weekStartsOn: d.workspace.week_starts_on, timezone: d.workspace.timezone, properties: props, users },
  };
  cache.set(d, out);
  return out;
}

// ---------------------------------------------------------------- hooks

const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => listeners.delete(l);
};

export const useAppState = (): AppState => useSyncExternalStore(subscribe, getState);

/** For components rendered only once the app is ready. */
export function useData(): Data {
  const s = useAppState();
  if (!s.data) throw new Error('The app data is not loaded yet.');
  return s.data;
}

export function useDerived(): Derived {
  return derive(useData());
}

// Stay current: when the window regains focus, and every two minutes while it is visible.
if (typeof window !== 'undefined') {
  window.addEventListener('focus', () => void refresh());
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') void refresh();
  });
  window.setInterval(() => {
    if (document.visibilityState === 'visible') void refresh();
  }, 120_000);
}
