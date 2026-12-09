// The app's documents, typed, on top of a Store.
//
//   global                      who exists: users, the workspace, API tokens, one-time sign-in links
//   ws/<workspace>/data         one workspace's properties, templates, views and tasks
//   ws/<workspace>/notes/<task> a task's notes, as Markdown text
//   ws/<workspace>/events/<task> a task's activity, oldest first
import type { ApiToken, ID, ISODateTime, TaskEvent, User, Workspace, WorkspaceData } from '../shared/types';
import type { Effects } from '../shared/ops';
import { newId } from '../shared/ids';
import { updateJSON, type Store } from './store';

/** An API token as stored: the public record plus the SHA-256 of the token. The token itself is never kept. */
export interface StoredToken extends ApiToken {
  hash: string;
}

/** A one-time sign-in link. Only the SHA-256 of its token is kept. */
export interface LoginLink {
  id: ID;
  hash: string;
  created_at: ISODateTime;
  expires_at: ISODateTime;
  used_at: ISODateTime | null;
  /** When set, the link only signs in this address. */
  email?: string | null;
}

/** Settings an operator can change while the site is running, without a deploy. */
export interface SiteSettings {
  /** The Google OAuth client ID. Not a secret: it appears in the sign-in page. Google sign-in is off without one. */
  google_client_id?: string | null;
}

export interface GlobalDoc {
  users: User[];
  workspaces: Workspace[];
  tokens: StoredToken[];
  links: LoginLink[];
  settings: SiteSettings;
}

export const KEY = {
  global: 'global',
  data: (ws: ID) => `ws/${ws}/data`,
  notes: (ws: ID, task: ID) => `ws/${ws}/notes/${task}`,
  events: (ws: ID, task: ID) => `ws/${ws}/events/${task}`,
};

// A document written by an older version may lack a list. Fill it in place rather than trusting the shape.
function fillGlobal(doc: Partial<GlobalDoc>): GlobalDoc {
  doc.users ??= [];
  doc.workspaces ??= [];
  doc.tokens ??= [];
  doc.links ??= [];
  doc.settings ??= {};
  return doc as GlobalDoc;
}

function fillData(doc: Partial<WorkspaceData>): WorkspaceData {
  doc.properties ??= [];
  doc.templates ??= [];
  doc.views ??= [];
  doc.tasks ??= [];
  return doc as WorkspaceData;
}

/** Runs `work` on every item, a few at a time, so a big change does not make hundreds of round trips in a row. */
async function inParallel<T>(items: T[], work: (item: T) => Promise<void>, limit = 8): Promise<void> {
  let next = 0;
  const worker = async () => {
    while (next < items.length) await work(items[next++]);
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
}

const logFailure = (what: string, key: string, error: unknown) =>
  console.error(`[facet] ${what} failed for ${key}:`, error);

export class Repo {
  constructor(private store: Store) {}

  // ------------------------------------------------------------ global

  async global(): Promise<GlobalDoc> {
    return fillGlobal((await this.store.get<Partial<GlobalDoc>>(KEY.global))?.value ?? {});
  }

  /** `change` may run more than once (see updateJSON). Returns the document as saved. */
  async updateGlobal<R>(change: (global: GlobalDoc) => R): Promise<{ global: GlobalDoc; result: R }> {
    const { value, result } = await updateJSON<Partial<GlobalDoc>, R>(this.store, KEY.global, () => ({}), (doc) => change(fillGlobal(doc)));
    return { global: fillGlobal(value), result };
  }

  // ------------------------------------------------------------ workspace data

  async data(ws: ID): Promise<WorkspaceData> {
    return fillData((await this.store.get<Partial<WorkspaceData>>(KEY.data(ws)))?.value ?? {});
  }

  /** `change` may run more than once (see updateJSON). Returns the document as saved. */
  async updateData<R>(ws: ID, change: (data: WorkspaceData) => R): Promise<{ data: WorkspaceData; result: R }> {
    const { value, result } = await updateJSON<Partial<WorkspaceData>, R>(this.store, KEY.data(ws), () => ({}), (doc) => change(fillData(doc)));
    return { data: fillData(value), result };
  }

  // ------------------------------------------------------------ notes and activity

  async notes(ws: ID, task: ID): Promise<string> {
    return (await this.store.getText(KEY.notes(ws, task))) ?? '';
  }

  async events(ws: ID, task: ID): Promise<TaskEvent[]> {
    return (await this.store.get<TaskEvent[]>(KEY.events(ws, task)))?.value ?? [];
  }

  /**
   * Carries out what an op asked for outside the workspace document: notes to write or copy, activity to
   * record, and the notes and activity of tasks that are gone for good.
   *
   * Call it only after the workspace document itself was saved. A failure here is logged and does not fail
   * the request, because the change it belongs to has already happened.
   *
   * Returns the activity entries that were saved.
   */
  async applyEffects(ws: ID, fx: Effects, actorId: ID, now: ISODateTime): Promise<TaskEvent[]> {
    // Written notes first, so a copy made in the same change picks up the new text.
    await inParallel(fx.notesWrites, async ({ task_id, text }) => {
      const key = KEY.notes(ws, task_id);
      try {
        if (text) await this.store.setText(key, text);
        else await this.store.delete(key);
      } catch (e) {
        logFailure('notes write', key, e);
      }
    });

    await inParallel(fx.notesCopies, async ({ from, to }) => {
      const key = KEY.notes(ws, to);
      try {
        const text = await this.store.getText(KEY.notes(ws, from));
        if (text) await this.store.setText(key, text);
      } catch (e) {
        logFailure('notes copy', key, e);
      }
    });

    // Activity is one list per task. Several requests may add to the same list, so each append is compare-and-swap.
    const byTask = new Map<ID, TaskEvent[]>();
    for (const e of fx.events) {
      if (fx.removed.has(e.task_id)) continue;
      const event: TaskEvent = {
        id: newId('ev'),
        task_id: e.task_id,
        actor_id: actorId,
        type: e.type,
        body: e.body ?? '',
        data: e.data ?? {},
        created_at: now,
      };
      const list = byTask.get(e.task_id);
      if (list) list.push(event);
      else byTask.set(e.task_id, [event]);
    }
    const saved: TaskEvent[] = [];
    await inParallel([...byTask], async ([taskId, events]) => {
      const key = KEY.events(ws, taskId);
      try {
        await updateJSON<TaskEvent[], void>(this.store, key, () => [], (list) => void list.push(...events));
        saved.push(...events);
      } catch (e) {
        logFailure('activity write', key, e);
      }
    });

    await inParallel([...fx.removed], async (taskId) => {
      for (const key of [KEY.notes(ws, taskId), KEY.events(ws, taskId)]) {
        try {
          await this.store.delete(key);
        } catch (e) {
          logFailure('clean-up', key, e);
        }
      }
    });

    return saved;
  }
}
