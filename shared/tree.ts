// The task tree: depth, inherited metadata, and who can see what.
// The server runs this on the whole workspace; the browser runs the same code on the part a person can see.
import type {
  ID, PropValues, Sharing, StoredTask, Task, TaskComputed, TaskInput, PathEntry, HiddenParentContext,
} from './types';
import { isClosed } from './types';

export interface TreeOptions {
  /** Human members of the workspace: who 'workspace' sharing reaches. Agents are never included by it. */
  humanMemberIds: ID[];
}

export interface TreeIndex<T extends StoredTask = TaskInput> {
  byId: Map<ID, T>;
  /** Children in display order. Key null holds top-level tasks and any task whose parent is not in the set. */
  children: Map<ID | null, T[]>;
}

export const byPosition = (a: StoredTask, b: StoredTask) =>
  a.position - b.position || a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id);

export function indexTasks<T extends StoredTask>(tasks: T[]): TreeIndex<T> {
  const byId = new Map<ID, T>();
  for (const t of tasks) byId.set(t.id, t);
  const children = new Map<ID | null, T[]>();
  for (const t of tasks) {
    const key = t.parent_id && byId.has(t.parent_id) ? t.parent_id : null;
    let list = children.get(key);
    if (!list) children.set(key, (list = []));
    list.push(t);
  }
  for (const list of children.values()) list.sort(byPosition);
  return { byId, children };
}

export function sharingUsers(sharing: Sharing, humanMemberIds: ID[]): ID[] {
  if (sharing.mode === 'users') return sharing.user_ids;
  if (sharing.mode === 'workspace') return humanMemberIds;
  return [];
}

/** Computes every derived field for every task in the set. */
export function computeTree(tasks: TaskInput[], opts: TreeOptions): Map<ID, TaskComputed> {
  const { children } = indexTasks(tasks);
  const out = new Map<ID, TaskComputed>();

  const visit = (t: TaskInput, parentTask: TaskInput | null, parent: TaskComputed | null) => {
    let baseProps: PropValues = {};
    let baseSources: Record<ID, ID> = {};
    let baseAudience: ID[] = [];
    let baseSharing: Sharing = { mode: 'private' };
    let baseSharingFrom: ID | null = null;
    let depth = 0;
    let path: PathEntry[] = [];
    let hasParent = false;

    if (parentTask && parent) {
      hasParent = true;
      baseProps = parent.effective_props;
      for (const key of Object.keys(parent.effective_props)) {
        baseSources[key] = parent.inherited_from[key] ?? parentTask.id;
      }
      baseAudience = parent.audience;
      baseSharing = parent.effective_sharing;
      baseSharingFrom = parent.sharing_from ?? (parentTask.sharing ? parentTask.id : null);
      depth = parent.depth + 1;
      path = [...parent.path, { id: parentTask.id, title: parentTask.title }];
    } else if (t.parent_id && t.ctx) {
      const c: HiddenParentContext = t.ctx;
      hasParent = true;
      baseProps = c.base_props;
      baseSources = { ...c.base_sources };
      baseAudience = c.base_audience;
      baseSharing = c.base_sharing;
      baseSharingFrom = c.base_sharing_from;
      depth = c.base_depth + 1;
      path = c.base_path;
    }

    const effective: PropValues = { ...baseProps };
    const inherited_from: Record<ID, ID> = {};
    for (const key of Object.keys(effective)) inherited_from[key] = baseSources[key];
    for (const [key, value] of Object.entries(t.props)) {
      delete inherited_from[key];
      if (value === null || value === undefined) delete effective[key];
      else effective[key] = value;
    }

    let effective_sharing: Sharing;
    let sharing_from: ID | null;
    const audience = new Set<ID>();
    if (t.sharing) {
      effective_sharing = t.sharing;
      sharing_from = null;
      for (const u of sharingUsers(t.sharing, opts.humanMemberIds)) audience.add(u);
    } else if (hasParent) {
      effective_sharing = baseSharing;
      sharing_from = baseSharingFrom;
      for (const u of baseAudience) audience.add(u);
    } else {
      effective_sharing = { mode: 'private' };
      sharing_from = null;
    }
    audience.add(t.owner_id);
    if (t.assignee_id) audience.add(t.assignee_id);

    const kids = children.get(t.id) ?? [];
    const computed: TaskComputed = {
      depth,
      effective_props: effective,
      inherited_from,
      audience: [...audience],
      effective_sharing,
      sharing_from,
      path,
      child_count: kids.length,
      open_child_count: kids.reduce((n, k) => n + (isClosed(k.status) ? 0 : 1), 0),
    };
    out.set(t.id, computed);
    for (const k of kids) visit(k, t, computed);
  };

  for (const root of children.get(null) ?? []) visit(root, null, null);
  return out;
}

/** Stored tasks plus their computed fields. */
export function materialize(tasks: TaskInput[], opts: TreeOptions): Task[] {
  const computed = computeTree(tasks, opts);
  return tasks.map((t) => ({ ...t, ...computed.get(t.id)! }));
}

/**
 * The tasks one person can see, out of the whole workspace. A visible task under a parent the person
 * cannot see carries a context, so its inherited values and audience still come out right.
 */
export function projectForViewer(all: StoredTask[], viewerId: ID, opts: TreeOptions): TaskInput[] {
  const active = all.filter((t) => !t.deleted_at);
  const computed = computeTree(active, opts);
  const byId = new Map(active.map((t) => [t.id, t]));
  const visible = new Set<ID>();
  for (const t of active) if (computed.get(t.id)!.audience.includes(viewerId)) visible.add(t.id);

  const result: TaskInput[] = [];
  for (const t of active) {
    if (!visible.has(t.id)) continue;
    if (!t.parent_id || visible.has(t.parent_id)) {
      result.push({ ...t });
      continue;
    }
    const parentTask = byId.get(t.parent_id);
    const parent = parentTask ? computed.get(parentTask.id) : undefined;
    if (!parentTask || !parent) {
      result.push({ ...t, parent_id: null });
      continue;
    }
    const base_props: PropValues = {};
    const base_sources: Record<ID, ID> = {};
    for (const [key, value] of Object.entries(parent.effective_props)) {
      if (key in t.props) continue; // the child sets its own; the parent's value stays private
      base_props[key] = value;
      base_sources[key] = parent.inherited_from[key] ?? parentTask.id;
    }
    const base_path: PathEntry[] = [...parent.path, { id: parentTask.id, title: parentTask.title }].map((p) => ({
      id: p.id,
      title: visible.has(p.id) ? p.title : null,
    }));
    result.push({
      ...t,
      ctx: {
        base_props,
        base_sources,
        base_audience: parent.audience,
        base_sharing: parent.effective_sharing,
        base_sharing_from: parent.sharing_from ?? (parentTask.sharing ? parentTask.id : null),
        base_depth: parent.depth,
        base_path,
      },
    });
  }
  return result;
}

/** A task's descendants, depth first, in display order. */
export function descendantsOf<T extends StoredTask>(index: TreeIndex<T>, id: ID): T[] {
  const out: T[] = [];
  const walk = (pid: ID) => {
    for (const child of index.children.get(pid) ?? []) {
      out.push(child);
      walk(child.id);
    }
  };
  walk(id);
  return out;
}

/** 0 for a task without children, 1 when it has children but no grandchildren, and so on. */
export function subtreeHeight<T extends StoredTask>(index: TreeIndex<T>, id: ID): number {
  let max = 0;
  for (const child of index.children.get(id) ?? []) max = Math.max(max, 1 + subtreeHeight(index, child.id));
  return max;
}

/** Ancestor ids, nearest first. Stops where the chain leaves the set. */
export function ancestorIds<T extends StoredTask>(byId: Map<ID, T>, id: ID): ID[] {
  const out: ID[] = [];
  let cur = byId.get(id);
  const seen = new Set<ID>([id]);
  while (cur?.parent_id && byId.has(cur.parent_id) && !seen.has(cur.parent_id)) {
    out.push(cur.parent_id);
    seen.add(cur.parent_id);
    cur = byId.get(cur.parent_id);
  }
  return out;
}

// ---------------------------------------------------------------- ordering among siblings

const GAP = 1024;

/**
 * A position for a task among `siblings` (already sorted ascending, and not containing the task being placed).
 * With no hint it goes last.
 */
export function positionAmong(
  siblings: { id: ID; position: number }[],
  hint: { before_id?: ID | null; after_id?: ID | null; position?: number; first?: boolean } = {},
): number {
  if (typeof hint.position === 'number' && Number.isFinite(hint.position)) return hint.position;
  if (siblings.length === 0) return GAP;
  if (hint.first) return siblings[0].position - GAP;
  if (hint.before_id) {
    const i = siblings.findIndex((s) => s.id === hint.before_id);
    if (i === 0) return siblings[0].position - GAP;
    if (i > 0) return (siblings[i - 1].position + siblings[i].position) / 2;
  }
  if (hint.after_id) {
    const i = siblings.findIndex((s) => s.id === hint.after_id);
    if (i >= 0 && i < siblings.length - 1) return (siblings[i].position + siblings[i + 1].position) / 2;
  }
  return siblings[siblings.length - 1].position + GAP;
}

/** Re-spaces positions when repeated halving has made them too close to split again. */
export function respaceIfCrowded<T extends { position: number }>(siblings: T[]): boolean {
  let crowded = false;
  for (let i = 1; i < siblings.length; i++) {
    if (Math.abs(siblings[i].position - siblings[i - 1].position) < 1e-6) crowded = true;
  }
  if (!crowded) return false;
  siblings.forEach((s, i) => (s.position = (i + 1) * GAP));
  return true;
}
