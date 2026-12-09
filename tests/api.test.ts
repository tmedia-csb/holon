// Tests for the HTTP API, run against an in-memory store through app.request().
//
// The starter content a new workspace gets is written elsewhere and may change, so nothing here
// assumes a workspace is empty or not after sign-in: every test creates what it needs and checks
// for those tasks by id or by a marker in the title.
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { FilterGroup } from '../shared/types';
import { googleCalendarUrl } from '../shared/calendar';
import * as starter from '../shared/starter';
import { createApp, environmentFor, onOffSetting, type AppDeps, type AppEnv } from '../server/app';
import { sha256, type GoogleProfile } from '../server/auth';
import { KEY } from '../server/repo';
import { CAS_ATTEMPTS, FileStore, MemoryStore, StoreBusyError, updateJSON, type Store, type WriteCondition } from '../server/store';
import handler from '../netlify/functions/api.mts';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

// ---------------------------------------------------------------- a server and some people to test with

interface Res {
  status: number;
  body: any;
  text: string;
  headers: Headers;
}

/** Sends one request. A header set to null is left off. */
interface Client {
  (method: string, path: string, body?: unknown, headers?: Record<string, string | null>): Promise<Res>;
  /** The caller's user id, when known. */
  id: string;
  /** Every response body this client has received, so a test can check nothing private was ever sent to it. */
  log: string[];
}

const SECRET = 'test-bootstrap-secret';
const START = Date.parse('2026-03-04T15:00:00.000Z'); // 9 am on Wednesday 4 March 2026 in Chicago
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

function server(options: { env?: Partial<AppEnv>; store?: Store; verifyGoogle?: AppDeps['verifyGoogle'] } = {}) {
  const store = options.store ?? new MemoryStore();
  let clock = START;
  const env: AppEnv = {
    sessionSecret: 'test-session-secret',
    googleClientId: null,
    bootstrapSecret: SECRET,
    allowedDomains: ['example.test'],
    workspaceName: 'Test Co',
    timezone: 'America/Chicago',
    appName: 'Holon',
    starterContent: true,
    environment: 'local',
    ...options.env,
  };
  // Every request happens one second after the one before, so no two changes share a timestamp.
  const app = createApp({ store, env, verifyGoogle: options.verifyGoogle, now: () => new Date((clock += 1000)) });

  function client(auth: { cookie?: string; token?: string } = {}, id = ''): Client {
    const log: string[] = [];
    const call = async (method: string, route: string, body?: unknown, headers: Record<string, string | null> = {}): Promise<Res> => {
      const h: Record<string, string | null> = {};
      if (auth.token) h.authorization = `Bearer ${auth.token}`;
      if (auth.cookie) {
        h.cookie = auth.cookie;
        // What a browser sends with a request that changes something.
        if (method !== 'GET') h.origin = 'http://localhost';
      }
      let payload: string | undefined;
      if (body !== undefined) {
        payload = typeof body === 'string' ? body : JSON.stringify(body);
        h['content-type'] = 'application/json';
      }
      Object.assign(h, headers);
      const sent = Object.fromEntries(Object.entries(h).filter(([, v]) => v !== null)) as Record<string, string>;
      const res = await app.request(`/api/v1${route}`, { method, headers: sent, body: payload });
      const text = await res.text();
      let json: any = null;
      try {
        json = JSON.parse(text);
      } catch {
        // not JSON (the guide)
      }
      log.push(text);
      return { status: res.status, body: json, text, headers: res.headers };
    };
    return Object.assign(call, { id, log });
  }

  const anon = client();
  const cookieOf = (res: Res) => (res.headers.get('set-cookie') ?? '').split(';')[0];

  /** Signs a person in the way a developer does locally, and returns a client that acts as them. */
  async function signIn(email: string, name: string): Promise<Client> {
    const res = await anon('POST', '/auth/dev', { email, name });
    if (res.status !== 200) throw new Error(`Could not sign in ${email}: ${res.status} ${res.text}`);
    return client({ cookie: cookieOf(res) }, res.body.user.id);
  }

  return {
    app,
    store,
    env,
    anon,
    client,
    cookieOf,
    signIn,
    withToken: (token: string, id = '') => client({ token }, id),
    advance: (ms: number) => void (clock += ms),
    now: () => clock,
  };
}

/** Ann owns the workspace (she signed in first). Ben and Cat are members. Claude is the agent, acting through a token. */
async function world(options: Parameters<typeof server>[0] = {}) {
  const s = server(options);
  const ann = await s.signIn('ann@example.test', 'Ann');
  const ben = await s.signIn('ben@example.test', 'Ben');
  const cat = await s.signIn('cat@example.test', 'Cat');
  const made = await ann('POST', '/tokens', { name: 'Claude for tests', as: 'claude' });
  if (made.status !== 200) throw new Error(`Could not make a token for Claude: ${made.text}`);
  const claude = s.withToken(made.body.token, made.body.api_token.user_id);
  const workspaceId: string = (await ann('GET', '/bootstrap')).body.workspace.id;

  /** Creates a task and returns it as its creator sees it. */
  const task = async (who: Client, input: Record<string, unknown>) => {
    const res = await who('POST', '/tasks', input);
    if (res.status !== 201) throw new Error(`Could not create a task: ${res.status} ${res.text}`);
    return res.body.task;
  };
  const property = async (who: Client, input: Record<string, unknown>) => {
    const res = await who('POST', '/properties', input);
    if (res.status !== 200) throw new Error(`Could not create a property: ${res.status} ${res.text}`);
    return res.body.property;
  };
  /** One task as a person sees it, or null when the API says there is no such task. */
  const get = async (who: Client, id: string) => {
    const res = await who('GET', `/tasks/${id}`);
    return res.status === 200 ? res.body.task : null;
  };
  /** Ids of every task a person can see, closed ones included. */
  const visibleIds = async (who: Client): Promise<string[]> => ids((await who('GET', '/bootstrap')).body.tasks);

  return { ...s, ann, ben, cat, claude, workspaceId, task, property, get, visibleIds };
}

const ids = (list: { id: string }[]): string[] => list.map((x) => x.id);
const titles = (list: { title: string }[]): string[] => list.map((x) => x.title);
const and = (...conditions: FilterGroup['conditions']): FilterGroup => ({ combinator: 'and', conditions });
const or = (...conditions: FilterGroup['conditions']): FilterGroup => ({ combinator: 'or', conditions });
const asQuery = (filter: FilterGroup) => encodeURIComponent(JSON.stringify(filter));
const share = (...user_ids: string[]) => ({ mode: 'users', user_ids });
const WORKSPACE = { mode: 'workspace' };
const PRIVATE = { mode: 'private' };

function expectError(res: Res, status: number, code: string) {
  expect(res.status, res.text).toBe(status);
  expect(res.body).toEqual({ error: { code, message: expect.any(String) } });
  expect(res.body.error.message.length).toBeGreaterThan(5);
}

// ---------------------------------------------------------------- storage

describe('storage', () => {
  const contract = (name: string, make: () => Promise<{ store: Store; done: () => Promise<void> }>) => {
    describe(name, () => {
      it('reads back what was written, as a fresh copy each time', async () => {
        const { store, done } = await make();
        expect(await store.get('ws/w_1/data')).toBeNull();
        expect(await store.set('ws/w_1/data', { tasks: [1, 2] })).toBe(true);
        const first = await store.get<{ tasks: number[] }>('ws/w_1/data');
        first!.value.tasks.push(3);
        expect((await store.get<{ tasks: number[] }>('ws/w_1/data'))!.value).toEqual({ tasks: [1, 2] });
        expect(first!.etag).toBeTruthy();
        await done();
      });

      it('writes only when the condition holds', async () => {
        const { store, done } = await make();
        expect(await store.set('global', { n: 1 }, { ifNew: true })).toBe(true);
        expect(await store.set('global', { n: 2 }, { ifNew: true })).toBe(false);
        const { etag } = (await store.get('global'))!;
        expect(await store.set('global', { n: 3 }, { ifMatch: 'not-the-etag' })).toBe(false);
        expect(await store.set('global', { n: 4 }, { ifMatch: etag })).toBe(true);
        // The etag moved on with that write, so the old one no longer matches.
        expect(await store.set('global', { n: 5 }, { ifMatch: etag })).toBe(false);
        expect((await store.get('global'))!.value).toEqual({ n: 4 });
        expect(await store.set('missing', { n: 1 }, { ifMatch: etag })).toBe(false);
        expect(await store.get('missing')).toBeNull();
        await done();
      });

      it('keeps text, and deletes', async () => {
        const { store, done } = await make();
        expect(await store.getText('ws/w_1/notes/t_1')).toBeNull();
        await store.setText('ws/w_1/notes/t_1', '# Notes\n\nWith "quotes" and unicode: café ✓');
        expect(await store.getText('ws/w_1/notes/t_1')).toBe('# Notes\n\nWith "quotes" and unicode: café ✓');
        await store.set('ws/w_1/events/t_1', [{ id: 1 }]);
        await store.delete('ws/w_1/notes/t_1');
        await store.delete('ws/w_1/events/t_1');
        await store.delete('never/existed');
        expect(await store.getText('ws/w_1/notes/t_1')).toBeNull();
        expect(await store.get('ws/w_1/events/t_1')).toBeNull();
        await done();
      });
    });
  };

  contract('MemoryStore', async () => ({ store: new MemoryStore(), done: async () => {} }));
  contract('FileStore', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'facet-store-'));
    return { store: new FileStore(dir), done: () => rm(dir, { recursive: true, force: true }) };
  });

  it('FileStore keeps one readable file per document and never leaves its folder', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'facet-store-'));
    const store = new FileStore(dir);
    await store.set('ws/w_1/data', { hello: 'there' });
    await store.setText('ws/w_1/notes/t_1', 'plain text');
    expect(JSON.parse(await readFile(path.join(dir, 'ws', 'w_1', 'data.json'), 'utf8'))).toEqual({ hello: 'there' });
    expect(await readFile(path.join(dir, 'ws', 'w_1', 'notes', 't_1.txt'), 'utf8')).toBe('plain text');
    // The etag is a hash of the content: the same content gives the same etag.
    const before = (await store.get('ws/w_1/data'))!.etag;
    await store.set('ws/w_1/data', { hello: 'there' });
    expect((await store.get('ws/w_1/data'))!.etag).toBe(before);
    for (const key of ['../outside', 'ws/../../etc/passwd', '/absolute', 'a//b', 'with space', '']) {
      await expect(store.get(key)).rejects.toThrow('Unsafe storage key');
      await expect(store.setText(key, 'x')).rejects.toThrow('Unsafe storage key');
    }
    // Two conditional writes racing on the same etag: exactly one wins.
    const { etag } = (await store.get('ws/w_1/data'))!;
    const results = await Promise.all([1, 2, 3].map((n) => store.set('ws/w_1/data', { winner: n }, { ifMatch: etag })));
    expect(results.filter(Boolean)).toHaveLength(1);
    await rm(dir, { recursive: true, force: true });
  });

  describe('compare-and-swap', () => {
    /** Refuses the next few conditional writes, the way a store does when someone else wrote first. */
    class Refusing extends MemoryStore {
      refuse = 0;
      attempts = 0;
      async set<T>(key: string, value: T, cond?: WriteCondition): Promise<boolean> {
        if (cond && (cond.ifNew || cond.ifMatch !== undefined)) {
          this.attempts++;
          if (this.refuse > 0) {
            this.refuse--;
            return false;
          }
        }
        return super.set(key, value, cond);
      }
    }

    it('starts over on a fresh copy when a write is refused', async () => {
      const store = new Refusing();
      await store.set('doc', { count: 10 });
      store.refuse = 2;
      let runs = 0;
      const { value, result } = await updateJSON<{ count: number }, string>(store, 'doc', () => ({ count: 0 }), (doc) => {
        runs++;
        doc.count += 1;
        return 'done';
      });
      expect(runs).toBe(3);
      expect(result).toBe('done');
      // Three runs, but each on a fresh copy: the change is applied once, not three times.
      expect(value).toEqual({ count: 11 });
      expect((await store.get('doc'))!.value).toEqual({ count: 11 });
    });

    it(`gives up after ${CAS_ATTEMPTS} attempts and leaves the document alone`, async () => {
      const store = new Refusing();
      await store.set('doc', { count: 10 });
      store.refuse = 99;
      await expect(updateJSON<{ count: number }, void>(store, 'doc', () => ({ count: 0 }), (doc) => void doc.count++)).rejects.toBeInstanceOf(StoreBusyError);
      expect(store.attempts).toBe(CAS_ATTEMPTS);
      expect((await store.get('doc'))!.value).toEqual({ count: 10 });
    });

    it('creates the document when there is none, and only if still none', async () => {
      const store = new Refusing();
      const { value } = await updateJSON<{ list: string[] }, void>(store, 'new', () => ({ list: [] }), (doc) => void doc.list.push('a'));
      expect(value).toEqual({ list: ['a'] });
      expect((await store.get('new'))!.value).toEqual({ list: ['a'] });
    });

    it('writes nothing when the change throws, or changes nothing', async () => {
      const store = new Refusing();
      await store.set('doc', { count: 10 });
      const { etag } = (await store.get('doc'))!;
      await expect(updateJSON<{ count: number }, void>(store, 'doc', () => ({ count: 0 }), (doc) => {
        doc.count = 999;
        throw new Error('refused by a rule');
      })).rejects.toThrow('refused by a rule');
      await updateJSON<{ count: number }, void>(store, 'doc', () => ({ count: 0 }), () => {});
      expect((await store.get('doc'))!).toEqual({ value: { count: 10 }, etag });
      expect(store.attempts).toBe(0);
    });
  });
});

// ---------------------------------------------------------------- public endpoints

describe('public endpoints', () => {
  it('GET /config says how to sign in', async () => {
    expect((await server().anon('GET', '/config')).body).toEqual({ app_name: 'Holon', google_client_id: null, dev_login: true, environment: 'local' });
    const prod = server({ env: { environment: 'production', googleClientId: 'client-123.apps.example.test', appName: 'Tasks' } });
    const res = await prod.anon('GET', '/config');
    expect(res.body).toEqual({ app_name: 'Tasks', google_client_id: 'client-123.apps.example.test', dev_login: false, environment: 'production' });
    expect(res.headers.get('cache-control')).toBe('no-store');
  });

  it('GET /guide is Markdown that an agent can follow', async () => {
    const res = await server().anon('GET', '/guide');
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/markdown');
    expect(res.text).toMatch(/^# Holon API guide/);
    // Its examples point at the address the guide was fetched from.
    expect(res.text).toContain('http://localhost/api/v1');
    for (const mention of [
      'Authorization: Bearer', 'curl ', '/bootstrap', 'POST /tasks/query', 'PATCH /tasks/:id', 'POST /tasks/:id/move', 'POST /tasks/:id/duplicate',
      'DELETE /tasks/:id', 'GET /trash', 'POST /tasks/:id/restore', 'DELETE /tasks/:id/purge', 'POST /tasks/:id/comments', 'GET /tasks/:id/events',
      'GET /tasks/:id/notes', 'GET /tasks/:id/calendar', 'GET /properties', 'GET /views/:id/tasks', 'GET /templates', 'GET /export', 'POST /tokens', 'POST /agents',
      'props_unset', 'effective_props', 'inherited_from', 'recurrence', '@me', 'include_closed',
    ]) {
      expect(res.text, `the guide should mention ${mention}`).toContain(mention);
    }
    expect(res.text).not.toMatch(/@(?!example\.test)[a-z0-9-]+\.(com|org|net)\b/i); // no real-looking addresses
  });

  it('answers unknown addresses and bad bodies with the standard error shape', async () => {
    const s = server();
    expectError(await s.anon('GET', '/nope'), 401, 'unauthenticated'); // under the API, an address is not confirmed or denied before sign-in
    expectError(await (await s.signIn('ann@example.test', 'Ann'))('GET', '/nope'), 404, 'not_found');
    const outside = await s.app.request('/api/v2/tasks');
    expect(outside.status).toBe(404);
    expect(await outside.json()).toEqual({ error: { code: 'not_found', message: 'There is nothing at that address.' } });

    expectError(await s.anon('POST', '/auth/dev', '{ not json'), 400, 'bad_request');
    expectError(await s.anon('POST', '/auth/dev', '[1, 2, 3]'), 400, 'bad_request');
    expectError(await s.anon('POST', '/auth/dev', '"just a string"'), 400, 'bad_request');
    expectError(await s.anon('POST', '/auth/dev', { email: 'not-an-address', name: 'X' }), 422, 'invalid');
    expectError(await s.anon('POST', '/auth/dev', 'x'.repeat(2_000_001)), 400, 'bad_request');
  });
});

// ---------------------------------------------------------------- signing in

describe('auth: joining the workspace', () => {
  it('makes the first person the owner and everyone after a member, with Claude there from the start', async () => {
    const s = server();
    const first = await s.anon('POST', '/auth/dev', { email: 'Ann@Example.test', name: '  Ann   Archer ' });
    expect(first.status).toBe(200);
    expect(first.body).toMatchObject({ role: 'owner', user: { email: 'ann@example.test', name: 'Ann Archer', kind: 'human' } });
    const second = await s.anon('POST', '/auth/dev', { email: 'ben@example.test', name: 'Ben' });
    expect(second.body).toMatchObject({ role: 'member', user: { email: 'ben@example.test' } });

    const ann = s.client({ cookie: s.cookieOf(first) });
    const boot = (await ann('GET', '/bootstrap')).body;
    expect(boot.me.id).toBe(first.body.user.id);
    expect(boot.role).toBe('owner');
    expect(boot.workspace).toMatchObject({ name: 'Test Co', allowed_domains: ['example.test'], timezone: 'America/Chicago', week_starts_on: 0 });
    expect(boot.today).toBe('2026-03-04');
    expect(boot.users.map((u: any) => [u.name, u.kind, u.email]).sort()).toEqual([
      ['Ann Archer', 'human', 'ann@example.test'],
      ['Ben', 'human', 'ben@example.test'],
      ['Claude', 'agent', null],
    ]);
    const roles = Object.fromEntries(boot.workspace.members.map((m: any) => [boot.users.find((u: any) => u.id === m.user_id).name, m.role]));
    expect(roles).toEqual({ 'Ann Archer': 'owner', Ben: 'member', Claude: 'member' });
    for (const key of ['properties', 'templates', 'views', 'tasks']) expect(Array.isArray(boot[key])).toBe(true);
    expect(typeof boot.server_time).toBe('string');
  });

  it('signs the same person in again as themselves, whatever the capitals in their address', async () => {
    const s = server();
    const first = await s.anon('POST', '/auth/dev', { email: 'ann@example.test', name: 'Ann' });
    await s.anon('POST', '/auth/dev', { email: 'ben@example.test', name: 'Ben' });
    const again = await s.anon('POST', '/auth/dev', { email: ' ANN@example.TEST ', name: 'Someone Else' });
    expect(again.body).toMatchObject({ role: 'owner', user: { id: first.body.user.id, name: 'Ann' } });
    const users = (await s.client({ cookie: s.cookieOf(again) })('GET', '/users')).body.users;
    expect(users.filter((u: any) => u.kind === 'human')).toHaveLength(2);
  });

  it('refuses an address from another domain, in plain words, and creates nothing', async () => {
    const s = server();
    const refusedFirst = await s.anon('POST', '/auth/dev', { email: 'mallory@elsewhere.test', name: 'Mallory' });
    expectError(refusedFirst, 403, 'forbidden');
    expect(refusedFirst.body.error.message).toBe('Holon is only open to people with an email address at example.test.');
    expect(refusedFirst.headers.get('set-cookie')).toBeNull();
    // A look-alike domain is still another domain.
    for (const email of ['mallory@example.test.elsewhere.test', 'mallory@notexample.test', 'mallory@sub.example.test', 'example.test@elsewhere.test']) {
      expectError(await s.anon('POST', '/auth/dev', { email, name: 'Mallory' }), 403, 'forbidden');
    }
    // Being turned away did not make Mallory the first person in: the next allowed person owns the workspace.
    const ann = await s.signIn('ann@example.test', 'Ann');
    const boot = (await ann('GET', '/bootstrap')).body;
    expect(boot.role).toBe('owner');
    expect(boot.users.map((u: any) => u.email)).not.toContain('mallory@elsewhere.test');
    expect(JSON.stringify((await s.store.get(KEY.global))!.value)).not.toContain('mallory');
  });

  it('runs the starter content once for the owner and once for each later member, on their first sign-in only', async () => {
    // What the starter content is belongs to shared/starter.ts. This checks only that it is asked for at the right moments.
    const forOwner = vi.spyOn(starter, 'seedOwner');
    const forMember = vi.spyOn(starter, 'seedMember');
    const s = server();

    const ann = await s.signIn('ann@example.test', 'Ann');
    expect(forOwner).toHaveBeenCalledTimes(1);
    expect(forMember).not.toHaveBeenCalled();
    const claude = (await ann('GET', '/users')).body.users.find((u: any) => u.kind === 'agent');
    const [, ownerCtx, , options] = forOwner.mock.calls[0];
    expect(ownerCtx).toMatchObject({ actor: { id: ann.id }, role: 'owner', today: '2026-03-04' });
    expect(ownerCtx.users.map((u) => u.id).sort()).toEqual([ann.id, claude.id].sort());
    expect(options).toEqual({ claudeId: claude.id });

    const ben = await s.signIn('ben@example.test', 'Ben');
    expect(forMember).toHaveBeenCalledTimes(1);
    expect(forMember.mock.calls[0][1]).toMatchObject({ actor: { id: ben.id }, role: 'member' });

    // Signing in again, by either of them, adds nothing.
    await s.signIn('ann@example.test', 'Ann');
    await s.signIn('ben@example.test', 'Ben');
    expect(forOwner).toHaveBeenCalledTimes(1);
    expect(forMember).toHaveBeenCalledTimes(1);
  });

  it('still signs a person in when the starter content fails', async () => {
    vi.spyOn(starter, 'seedOwner').mockImplementation(() => {
      throw new Error('starter content is broken');
    });
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const s = server();
    const ann = await s.signIn('ann@example.test', 'Ann');
    expect((await ann('GET', '/bootstrap')).body).toMatchObject({ role: 'owner', tasks: [], views: [] });
    expect((await ann('POST', '/tasks', { title: 'Still works' })).status).toBe(201);
    expect(errors).toHaveBeenCalledWith('[facet] starter content failed:', expect.any(Error));
  });

  it('adds nothing at anyone\'s first sign-in when the starter content is switched off', async () => {
    const forOwner = vi.spyOn(starter, 'seedOwner');
    const forMember = vi.spyOn(starter, 'seedMember');
    const s = server({ env: { starterContent: false } });
    const EMPTY = { properties: [], templates: [], views: [], tasks: [] };

    const ann = await s.signIn('ann@example.test', 'Ann');
    const boot = (await ann('GET', '/bootstrap')).body;
    expect(boot).toMatchObject({ role: 'owner', ...EMPTY });
    // Claude is still created with the workspace, and is the only other member.
    expect(boot.users.map((u: any) => [u.name, u.kind]).sort()).toEqual([['Ann', 'human'], ['Claude', 'agent']]);

    // A later member starts empty too, and signing in again changes nothing.
    const ben = await s.signIn('ben@example.test', 'Ben');
    expect((await ben('GET', '/bootstrap')).body).toMatchObject({ role: 'member', ...EMPTY });
    await s.signIn('ann@example.test', 'Ann');
    expect((await ann('GET', '/bootstrap')).body).toMatchObject(EMPTY);
    expect(forOwner).not.toHaveBeenCalled();
    expect(forMember).not.toHaveBeenCalled();

    // An empty workspace is a working one. Its owner builds it up from nothing, and can hand work to Claude.
    const area = await ann('POST', '/properties', { name: 'Area', type: 'select', options: ['Operations', 'Finance'] });
    expect(area.status).toBe(200);
    const view = await ann('POST', '/views', { name: 'Mine', config: { filter: { combinator: 'and', conditions: [{ field: 'assignee', op: 'is', value: '@me' }] } } });
    expect(view.status).toBe(200);
    expect((await ann('POST', '/templates', { name: 'Bill to pay', props: { Area: 'Finance' } })).status).toBe(200);
    const claude = boot.users.find((u: any) => u.kind === 'agent');
    const task = await ann('POST', '/tasks', { title: 'First real task', assignee_id: claude.id, props: { Area: 'Operations' } });
    expect(task.status).toBe(201);
    const after = (await ann('GET', '/bootstrap')).body;
    expect([after.properties.length, after.templates.length, after.views.length, after.tasks.length]).toEqual([1, 1, 1, 1]);
    // Nothing in it is marked as example content, so there is nothing for "Remove examples" to take out.
    expect([...after.tasks, ...after.views, ...after.templates].some((x: any) => x.sample)).toBe(false);
  });

  it('lets the owner change which domains may join', async () => {
    const w = await world();
    expectError(await w.anon('POST', '/auth/dev', { email: 'dee@partner.test', name: 'Dee' }), 403, 'forbidden');
    const changed = await w.ann('PATCH', '/workspace', { allowed_domains: ['example.test', '@Partner.test'] });
    expect(changed.body.workspace.allowed_domains).toEqual(['example.test', 'partner.test']);
    expect((await w.anon('POST', '/auth/dev', { email: 'dee@partner.test', name: 'Dee' })).body.role).toBe('member');
    // Someone already in stays in when their domain is taken off the list.
    await w.ann('PATCH', '/workspace', { allowed_domains: ['partner.test'] });
    expect((await w.ben('GET', '/me')).status).toBe(200);
    expect((await w.anon('POST', '/auth/dev', { email: 'ben@example.test', name: 'Ben' })).status).toBe(200);
    expectError(await w.anon('POST', '/auth/dev', { email: 'eve@example.test', name: 'Eve' }), 403, 'forbidden');
  });
});

describe('auth: sessions', () => {
  it('sets a cookie that scripts cannot read and that other sites cannot send', async () => {
    const s = server();
    const res = await s.anon('POST', '/auth/dev', { email: 'ann@example.test', name: 'Ann' });
    const cookie = res.headers.get('set-cookie')!;
    expect(cookie).toMatch(/^facet_session=[\w-]+\.[\w-]+\.[\w-]+;/); // a signed token, not the user id
    expect(cookie).toContain('HttpOnly');
    expect(cookie).toContain('Path=/');
    expect(cookie).toContain('SameSite=Lax');
    expect(cookie).toContain(`Max-Age=${30 * 24 * 60 * 60}`);
    expect(cookie).not.toContain('Secure'); // plain http on a developer's machine
    expect(cookie).not.toContain(res.body.user.id);
  });

  it('adds Secure everywhere except on a developer\'s machine', async () => {
    for (const environment of ['production', 'preview'] as const) {
      const s = server({ env: { environment } });
      const link = await s.anon('POST', '/auth/links', undefined, { authorization: `Bearer ${SECRET}` });
      const res = await s.anon('POST', '/auth/link', { token: link.body.token, email: 'ann@example.test', name: 'Ann' });
      expect(res.status).toBe(200);
      expect(res.headers.get('set-cookie')).toContain('Secure');
    }
  });

  it('answers 401 without a session, and for anything that is not a real one', async () => {
    const w = await world();
    const cookie = (await w.anon('POST', '/auth/dev', { email: 'ann@example.test', name: 'Ann' })).headers.get('set-cookie')!.split(';')[0];
    const jwt = cookie.split('=')[1];
    const [head, payload, signature] = jwt.split('.');
    const forgedPayload = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(payload, 'base64url').toString()), sub: w.ben.id })).toString('base64url');
    const unsigned = `${Buffer.from('{"alg":"none"}').toString('base64url')}.${payload}.`;

    const attempts: Record<string, string | null>[] = [
      {},
      { cookie: 'facet_session=' },
      { cookie: 'facet_session=not-a-token' },
      { cookie: `facet_session=${head}.${forgedPayload}.${signature}` }, // someone else's id under Ann's signature
      { cookie: `facet_session=${unsigned}` },
      { cookie: `facet_session=${jwt.slice(0, -3)}abc` },
      { cookie: `other_cookie=${jwt}` },
      { authorization: `Bearer ${jwt}` }, // a session is not an API token
      { authorization: 'Bearer fct_notarealtokennotarealtokennotarealtoken1' },
      { authorization: 'Basic YW5uOmFubg==' },
    ];
    for (const headers of attempts) {
      for (const [method, route] of [['GET', '/bootstrap'], ['GET', '/tasks'], ['GET', '/export'], ['POST', '/tasks'], ['GET', '/tokens'], ['GET', '/me']]) {
        const res = await w.anon(method, route, method === 'POST' ? { title: 'x' } : undefined, headers);
        expectError(res, 401, 'unauthenticated');
      }
    }
    // The real cookie does work, so the refusals above were about the cookie.
    expect((await w.anon('GET', '/me', undefined, { cookie })).body.me.id).toBe(w.ann.id);
  });

  it('does not accept a session signed with another secret, or made for another environment', async () => {
    const store = new MemoryStore();
    const preview = server({ store, env: { environment: 'preview' } });
    const link = await preview.anon('POST', '/auth/links', undefined, { authorization: `Bearer ${SECRET}` });
    const signedIn = await preview.anon('POST', '/auth/link', { token: link.body.token, email: 'ann@example.test', name: 'Ann' });
    const cookie = preview.cookieOf(signedIn);
    expect((await preview.anon('GET', '/me', undefined, { cookie })).status).toBe(200);

    // Same data, same secret, but production: a preview session is no use there.
    const production = server({ store, env: { environment: 'production' } });
    expectError(await production.anon('GET', '/me', undefined, { cookie }), 401, 'unauthenticated');
    // Same data and environment, different secret.
    const rotated = server({ store, env: { environment: 'preview', sessionSecret: 'a-new-secret' } });
    expectError(await rotated.anon('GET', '/me', undefined, { cookie }), 401, 'unauthenticated');
  });

  it('ends a session after 30 days, and at once on sign-out', async () => {
    const w = await world();
    w.advance(29 * DAY);
    expect((await w.ann('GET', '/me')).status).toBe(200);
    w.advance(2 * DAY);
    expectError(await w.ann('GET', '/me'), 401, 'unauthenticated');

    const fresh = await w.signIn('ann@example.test', 'Ann');
    const out = await fresh('POST', '/auth/logout');
    expect(out.body).toEqual({ ok: true });
    expect(out.headers.get('set-cookie')).toMatch(/^facet_session=;.*Max-Age=0/);
  });

  it('dev sign-in exists only on a developer\'s machine', async () => {
    for (const environment of ['production', 'preview'] as const) {
      const s = server({ env: { environment } });
      const res = await s.anon('POST', '/auth/dev', { email: 'ann@example.test', name: 'Ann' });
      expectError(res, 404, 'not_found');
      expect(res.headers.get('set-cookie')).toBeNull();
      expect(await s.store.get(KEY.global)).toBeNull();
      expect((await s.anon('GET', '/config')).body.dev_login).toBe(false);
    }
  });
});

describe('auth: requests from other sites', () => {
  it('refuses a change that carries the cookie from another origin, and changes nothing', async () => {
    const w = await world();
    const mine = await w.task(w.ann, { title: 'Untouched' });
    for (const origin of ['https://evil.example.test', 'http://localhost.evil.example.test', 'http://localhost:9999', 'https://localhost.', 'null', 'not a url']) {
      for (const [method, route, body] of [
        ['POST', '/tasks', { title: `Planted from ${origin}` }],
        ['PATCH', `/tasks/${mine.id}`, { title: 'Hijacked' }],
        ['DELETE', `/tasks/${mine.id}`, undefined],
        ['POST', '/tokens', { name: 'stolen' }],
        ['PATCH', '/workspace', { allowed_domains: ['evil.example.test'] }],
        ['POST', '/auth/logout', undefined],
      ] as const) {
        const res = await w.ann(method, route, body, { origin });
        expectError(res, 403, 'forbidden');
        expect(res.body.error.message).toBe('This request came from another site, so it was refused.');
      }
    }
    expect(await w.get(w.ann, mine.id)).toMatchObject({ title: 'Untouched', deleted_at: null });
    const all = (await w.ann('GET', '/tasks?q=Planted')).body.tasks;
    expect(all).toEqual([]);
    expect((await w.ann('GET', '/tokens')).body.tokens.map((t: any) => t.name)).not.toContain('stolen');
    expect((await w.ann('GET', '/bootstrap')).body.workspace.allowed_domains).toEqual(['example.test']);
  });

  it('accepts the same change from our own origin, or with no Origin header at all', async () => {
    const w = await world();
    expect((await w.ann('POST', '/tasks', { title: 'Same origin' }, { origin: 'http://localhost' })).status).toBe(201);
    expect((await w.ann('POST', '/tasks', { title: 'Capitals' }, { origin: 'HTTP://LOCALHOST' })).status).toBe(201);
    expect((await w.ann('POST', '/tasks', { title: 'No origin header' }, { origin: null })).status).toBe(201);
    // Reading is not a change.
    expect((await w.ann('GET', '/tasks', undefined, { origin: 'https://evil.example.test' })).status).toBe(200);
  });

  it('wants JSON from a browser, which a plain web form cannot send', async () => {
    const w = await world();
    for (const type of ['text/plain', 'application/x-www-form-urlencoded', 'multipart/form-data; boundary=x', null]) {
      const res = await w.ann('POST', '/tasks', JSON.stringify({ title: 'Form-planted' }), { 'content-type': type });
      expectError(res, 400, 'bad_request');
    }
    expect((await w.ann('GET', '/tasks?q=Form-planted')).body.tasks).toEqual([]);
    expect((await w.ann('POST', '/tasks', JSON.stringify({ title: 'Typed properly' }), { 'content-type': 'application/json; charset=utf-8' })).status).toBe(201);
    // A request with no body needs no content type.
    const mine = await w.task(w.ann, { title: 'To delete' });
    expect((await w.ann('DELETE', `/tasks/${mine.id}`, undefined, { 'content-type': null })).status).toBe(200);
  });

  it('does not apply either rule to an API token, which a browser never sends by itself', async () => {
    const w = await world();
    const res = await w.claude('POST', '/tasks', JSON.stringify({ title: 'From a script' }), { origin: 'https://somewhere.example.test', 'content-type': 'text/plain' });
    expect(res.status).toBe(201);
  });
});

describe('auth: one-time sign-in links', () => {
  const bootstrap = { authorization: `Bearer ${SECRET}` };

  it('needs the bootstrap secret to make one', async () => {
    const s = server();
    for (const headers of [{}, { authorization: 'Bearer wrong' }, { authorization: `Bearer ${SECRET}x` }, { authorization: `Basic ${SECRET}` }, { authorization: SECRET }] as Record<string, string>[]) {
      expectError(await s.anon('POST', '/auth/links', undefined, headers), 401, 'unauthenticated');
    }
    expect(await s.store.get(KEY.global)).toBeNull();
    // A signed-in person is not the operator.
    const ann = await s.signIn('ann@example.test', 'Ann');
    expectError(await ann('POST', '/auth/links'), 401, 'unauthenticated');
    // With no secret configured, nothing unlocks it: not even an empty one.
    const off = server({ env: { bootstrapSecret: null } });
    for (const headers of [{}, { authorization: 'Bearer ' }, { authorization: 'Bearer null' }, { authorization: `Bearer ${SECRET}` }] as Record<string, string>[]) {
      expectError(await off.anon('POST', '/auth/links', undefined, headers), 401, 'unauthenticated');
    }
  });

  it('signs one person in, once', async () => {
    const s = server({ env: { environment: 'production' } });
    const made = await s.anon('POST', '/auth/links', undefined, bootstrap);
    expect(made.status).toBe(200);
    expect(Object.keys(made.body).sort()).toEqual(['expires_at', 'path', 'token']);
    expect(made.body.path).toBe(`/welcome?token=${made.body.token}`);
    expect(Date.parse(made.body.expires_at) - s.now()).toBe(72 * HOUR);

    const used = await s.anon('POST', '/auth/link', { token: made.body.token, email: 'ann@example.test', name: 'Ann' });
    expect(used.body).toMatchObject({ role: 'owner', user: { email: 'ann@example.test' } });
    expect((await s.anon('GET', '/me', undefined, { cookie: s.cookieOf(used) })).body.me.email).toBe('ann@example.test');

    for (const email of ['ann@example.test', 'ben@example.test']) {
      const again = await s.anon('POST', '/auth/link', { token: made.body.token, email, name: 'Again' });
      expectError(again, 401, 'unauthenticated');
      expect(again.body.error.message).toBe('This sign-in link has already been used. Ask for a new one.');
      expect(again.headers.get('set-cookie')).toBeNull();
    }
    expect((await s.client({ cookie: s.cookieOf(used) })('GET', '/users')).body.users.filter((u: any) => u.kind === 'human')).toHaveLength(1);
  });

  it('cannot be used twice even when two people try at the same moment', async () => {
    const s = server({ env: { environment: 'production' } });
    const made = await s.anon('POST', '/auth/links', undefined, bootstrap);
    const results = await Promise.all(['ann', 'ben', 'cat'].map((n) => s.anon('POST', '/auth/link', { token: made.body.token, email: `${n}@example.test`, name: n })));
    expect(results.map((r) => r.status).sort()).toEqual([200, 401, 401]);
  });

  it('stops working after 72 hours', async () => {
    const s = server({ env: { environment: 'production' } });
    const early = await s.anon('POST', '/auth/links', undefined, bootstrap);
    const late = await s.anon('POST', '/auth/links', undefined, bootstrap);
    s.advance(72 * HOUR - 60_000);
    expect((await s.anon('POST', '/auth/link', { token: early.body.token, email: 'ann@example.test', name: 'Ann' })).status).toBe(200);
    s.advance(2 * 60_000);
    const res = await s.anon('POST', '/auth/link', { token: late.body.token, email: 'ben@example.test', name: 'Ben' });
    expectError(res, 401, 'unauthenticated');
    expect(res.body.error.message).toBe('This sign-in link has expired. Ask for a new one.');
  });

  it('refuses a made-up token, and an address from another domain without using the link up', async () => {
    const s = server({ env: { environment: 'production' } });
    const made = await s.anon('POST', '/auth/links', undefined, bootstrap);
    for (const token of ['guess', made.body.token.slice(0, -1), `${made.body.token}x`, made.body.token.toUpperCase()]) {
      expectError(await s.anon('POST', '/auth/link', { token, email: 'ann@example.test', name: 'Ann' }), 401, 'unauthenticated');
    }
    expectError(await s.anon('POST', '/auth/link', { email: 'ann@example.test', name: 'Ann' }), 422, 'invalid');
    expectError(await s.anon('POST', '/auth/link', { token: made.body.token, email: 'mallory@elsewhere.test', name: 'Mallory' }), 403, 'forbidden');
    expectError(await s.anon('POST', '/auth/link', { token: made.body.token, email: 'nonsense', name: 'Ann' }), 422, 'invalid');
    expect((await s.anon('POST', '/auth/link', { token: made.body.token, email: 'ann@example.test', name: 'Ann' })).status).toBe(200);
  });

  it('can be tied to one address, so whoever holds it cannot sign in as someone else', async () => {
    const s = server({ env: { environment: 'production' } });
    const first = await s.anon('POST', '/auth/links', undefined, bootstrap);
    await s.anon('POST', '/auth/link', { token: first.body.token, email: 'ann@example.test', name: 'Ann' });

    const forBen = await s.anon('POST', '/auth/links', { email: 'Ben@example.test' }, bootstrap);
    expect(Object.keys(forBen.body).sort()).toEqual(['expires_at', 'path', 'token']);
    const asAnn = await s.anon('POST', '/auth/link', { token: forBen.body.token, email: 'ann@example.test', name: 'Ann' });
    expectError(asAnn, 403, 'forbidden');
    expect(asAnn.body.error.message).toBe('This sign-in link was made for a different email address.');
    expect(asAnn.headers.get('set-cookie')).toBeNull();
    expect((await s.anon('POST', '/auth/link', { token: forBen.body.token, email: 'ben@example.test', name: 'Ben' })).body.role).toBe('member');

    expectError(await s.anon('POST', '/auth/links', { email: 'mallory@elsewhere.test' }, bootstrap), 403, 'forbidden');
    expectError(await s.anon('POST', '/auth/links', { email: 'nonsense' }, bootstrap), 422, 'invalid');
  });

  it('signs an existing person in as themselves, with a link made for their address', async () => {
    const w = await world();
    const made = await w.anon('POST', '/auth/links', { email: 'ben@example.test' }, bootstrap);
    const res = await w.anon('POST', '/auth/link', { token: made.body.token, email: 'ben@example.test', name: 'Renamed' });
    expect(res.body).toMatchObject({ role: 'member', user: { id: w.ben.id, name: 'Ben' } });
  });

  it('does not let a link made without an address become an existing person', async () => {
    const w = await world();
    const made = await w.anon('POST', '/auth/links', undefined, bootstrap);
    const res = await w.anon('POST', '/auth/link', { token: made.body.token, email: 'ben@example.test', name: 'Renamed' });
    expectError(res, 403, 'forbidden');
    expect(res.headers.get('set-cookie')).toBeNull();
  });

  it('is never stored or returned in a form that could be used again', async () => {
    const s = server();
    const made = await s.anon('POST', '/auth/links', undefined, bootstrap);
    const stored = JSON.stringify((await s.store.get<any>(KEY.global))!.value);
    expect(stored).not.toContain(made.body.token);
    expect(stored).toContain(sha256(made.body.token));
    expect(made.text).not.toContain('hash');
  });
});

describe('agents', () => {
  it('lets the owner add an agent that can be given a token, assigned work and renamed', async () => {
    const w = await world();
    const made = await w.ann('POST', '/agents', { name: '  Ads   agent ' });
    expect(made.status).toBe(200);
    expect(made.body.agent).toMatchObject({ name: 'Ads agent', kind: 'agent', email: null });
    const adsId = made.body.agent.id;
    expect(made.body.users.map((u: any) => u.name)).toEqual(expect.arrayContaining(['Ann', 'Ben', 'Cat', 'Claude', 'Ads agent']));
    expect(made.body.workspace.members.some((m: any) => m.user_id === adsId && m.role === 'member')).toBe(true);
    // Everyone in the workspace sees the new member.
    expect((await w.ben('GET', '/users')).body.users.map((u: any) => u.id)).toContain(adsId);

    // Its own token, by name or by id; the bootstrap secret can make one too.
    const tok = await w.ann('POST', '/tokens', { name: 'Ads worker', as: 'ads agent' });
    expect(tok.body.api_token.user_id).toBe(adsId);
    expect((await w.anon('POST', '/tokens', { name: 'Ads by secret', as: adsId }, { authorization: `Bearer ${SECRET}` })).body.api_token.user_id).toBe(adsId);
    const ads = w.withToken(tok.body.token, adsId);
    expect((await ads('GET', '/me')).body.me).toMatchObject({ id: adsId, kind: 'agent' });

    // Assigned by name, it sees the task; Claude does not.
    const t = await w.task(w.ann, { title: 'Pull the search-term report', assignee_id: 'Ads agent' });
    expect(t.assignee_id).toBe(adsId);
    expect(await w.get(ads, t.id)).not.toBeNull();
    expect(await w.get(w.claude, t.id)).toBeNull();

    const renamed = await w.ann('PATCH', `/agents/${adsId}`, { name: 'Ads' });
    expect(renamed.body.agent.name).toBe('Ads');
    expect(renamed.body.users.find((u: any) => u.id === adsId).name).toBe('Ads');
  });

  it('keeps names unique and leaves agents to the owner', async () => {
    const w = await world();
    expectError(await w.ben('POST', '/agents', { name: 'Sneaky' }), 403, 'forbidden');
    expectError(await w.ann('POST', '/agents', { name: '' }), 422, 'invalid');
    expectError(await w.ann('POST', '/agents', { name: 'x'.repeat(81) }), 422, 'invalid');
    expectError(await w.ann('POST', '/agents', { name: 'me' }), 422, 'invalid');
    expectError(await w.ann('POST', '/agents', { name: 'claude' }), 422, 'invalid');
    expectError(await w.ann('POST', '/agents', { name: 'Ben' }), 422, 'invalid');
    const books = (await w.ann('POST', '/agents', { name: 'Books' })).body.agent;
    expectError(await w.ann('PATCH', `/agents/${books.id}`, { name: 'Claude' }), 422, 'invalid');
    expect((await w.ann('PATCH', `/agents/${books.id}`, { name: 'books' })).body.agent.name).toBe('books'); // its own name, recased
    expectError(await w.ben('PATCH', `/agents/${books.id}`, { name: 'Mine now' }), 403, 'forbidden');
    expectError(await w.ann('PATCH', `/agents/${w.ben.id}`, { name: 'Robot Ben' }), 404, 'not_found'); // people are not agents
    expectError(await w.claude('POST', '/agents', { name: 'Claude two' }), 403, 'forbidden');
  });
});

describe('auth: API tokens', () => {
  it('makes a token for the caller, shows it once, and lets it act as them', async () => {
    const w = await world();
    const made = await w.ben('POST', '/tokens', { name: '  My laptop  ' });
    expect(made.status).toBe(200);
    expect(made.body.token).toMatch(/^fct_[23456789abcdefghjkmnpqrstuvwxyz]{40}$/);
    expect(made.body.api_token).toEqual({
      id: expect.stringMatching(/^tok_/),
      user_id: w.ben.id,
      name: 'My laptop',
      prefix: made.body.token.slice(0, 8),
      created_by: w.ben.id,
      created_at: expect.any(String),
      last_used_at: null,
      revoked_at: null,
    });
    const viaToken = w.withToken(made.body.token);
    expect((await viaToken('GET', '/me')).body).toMatchObject({ role: 'member', me: { id: w.ben.id } });
    expect((await viaToken('POST', '/tasks', { title: 'Made with a token' })).body.task.owner_id).toBe(w.ben.id);

    for (const as of ['me', '@me', w.ben.id, null, '']) expect((await w.ben('POST', '/tokens', { name: 'again', as })).body.api_token.user_id).toBe(w.ben.id);
    expectError(await w.ben('POST', '/tokens', {}), 422, 'invalid');
    expectError(await w.ben('POST', '/tokens', { name: '   ' }), 422, 'invalid');
  });

  it('lists a person\'s own tokens, without the token or its hash', async () => {
    const w = await world();
    const made = await w.ben('POST', '/tokens', { name: 'Ben token' });
    await w.cat('POST', '/tokens', { name: 'Cat token' });
    const list = await w.ben('GET', '/tokens');
    expect(list.body.tokens.map((t: any) => t.name)).toEqual(['Ben token']);
    expect(list.body.tokens[0]).toEqual(made.body.api_token);
    expect(list.text).not.toContain('hash');
    expect(list.text).not.toContain(made.body.token);
    // The owner also sees the agents' tokens, and nobody else's.
    expect((await w.ann('GET', '/tokens')).body.tokens.map((t: any) => t.name)).toEqual(['Claude for tests']);
    expect((await w.cat('GET', '/tokens')).body.tokens.map((t: any) => t.name)).toEqual(['Cat token']);
    expect((await w.claude('GET', '/tokens')).body.tokens.map((t: any) => t.name)).toEqual(['Claude for tests']);
  });

  it('stops working the moment it is revoked', async () => {
    const w = await world();
    const made = await w.ben('POST', '/tokens', { name: 'Short-lived' });
    const viaToken = w.withToken(made.body.token);
    expect((await viaToken('GET', '/me')).status).toBe(200);

    // Only its owner can revoke it.
    expectError(await w.cat('DELETE', `/tokens/${made.body.api_token.id}`), 404, 'not_found');
    expectError(await w.ann('DELETE', `/tokens/${made.body.api_token.id}`), 404, 'not_found');
    expect((await viaToken('GET', '/me')).status).toBe(200);

    expect((await w.ben('DELETE', `/tokens/${made.body.api_token.id}`)).body).toEqual({ removed: [made.body.api_token.id] });
    for (const [method, route] of [['GET', '/me'], ['GET', '/bootstrap'], ['POST', '/tasks'], ['GET', '/export']]) {
      const res = await viaToken(method, route, method === 'POST' ? { title: 'x' } : undefined);
      expectError(res, 401, 'unauthenticated');
      expect(res.body.error.message).toBe('That API token is not valid. It may have been revoked.');
    }
    expect((await w.ben('GET', '/tokens')).body.tokens).toEqual([]);
    expectError(await w.ben('DELETE', `/tokens/${made.body.api_token.id}`), 404, 'not_found');
  });

  it('lets only the owner make and revoke a token for the agent, and nobody make one for another person', async () => {
    const w = await world();
    for (const as of ['claude', 'CLAUDE', ' Claude ', w.claude.id]) {
      const res = await w.ann('POST', '/tokens', { name: `as ${as}`, as });
      expect(res.body.api_token).toMatchObject({ user_id: w.claude.id, created_by: w.ann.id });
      expect((await w.withToken(res.body.token)('GET', '/me')).body.me).toMatchObject({ kind: 'agent', name: 'Claude' });
    }
    const benTry = await w.ben('POST', '/tokens', { name: 'sneaky', as: 'claude' });
    expectError(benTry, 403, 'forbidden');
    expect(benTry.body.error.message).toBe('Only the workspace owner can make a token for an agent.');
    for (const who of [w.ann, w.ben]) {
      for (const as of [w.cat.id, 'cat@example.test', 'Cat', 'nobody']) {
        expectError(await who('POST', '/tokens', { name: 'impersonate', as }), 403, 'forbidden');
      }
    }
    // The agent may make a token for itself, like anyone, and may not make one for a person.
    expect((await w.claude('POST', '/tokens', { name: 'second' })).body.api_token.user_id).toBe(w.claude.id);
    expectError(await w.claude('POST', '/tokens', { name: 'x', as: w.ann.id }), 403, 'forbidden');

    const agentTokens = (await w.ann('GET', '/tokens')).body.tokens;
    expectError(await w.ben('DELETE', `/tokens/${agentTokens[0].id}`), 404, 'not_found');
    expect((await w.ann('DELETE', `/tokens/${agentTokens[0].id}`)).status).toBe(200);
    expectError(await w.claude('GET', '/me'), 401, 'unauthenticated'); // that first one was the token this test's Claude uses
  });

  it('the bootstrap secret can make an agent token before anyone has signed in, and nothing else', async () => {
    const s = server({ env: { environment: 'production' } });
    const bootstrap = { authorization: `Bearer ${SECRET}` };
    const made = await s.anon('POST', '/tokens', { name: 'Wire up Claude', as: 'claude' }, bootstrap);
    expect(made.status).toBe(200);
    expect(made.body.api_token).toMatchObject({ name: 'Wire up Claude', created_by: 'bootstrap' });

    const claude = s.withToken(made.body.token);
    const boot = (await claude('GET', '/bootstrap')).body;
    expect(boot.me).toMatchObject({ kind: 'agent', name: 'Claude', email: null, id: made.body.api_token.user_id });
    expect(boot.role).toBe('member');
    expect(boot.users).toHaveLength(1);
    expect((await claude('POST', '/tasks', { title: 'Claude was here first' })).status).toBe(201);

    // Never a person's token: there is no "me" behind the secret, and it may not name one.
    for (const body of [{ name: 'x' }, { name: 'x', as: 'me' }, { name: 'x', as: '@me' }, { name: 'x', as: 'nobody' }, { name: 'x', as: null }]) {
      const res = await s.anon('POST', '/tokens', body, bootstrap);
      expectError(res, 403, 'forbidden');
      expect(res.body.error.message).toContain('only make a token for an agent');
    }
    // The first person to sign in still becomes the owner, and the secret cannot make a token for them either.
    const link = await s.anon('POST', '/auth/links', undefined, bootstrap);
    const ann = await s.anon('POST', '/auth/link', { token: link.body.token, email: 'ann@example.test', name: 'Ann' });
    expect(ann.body.role).toBe('owner');
    for (const as of [ann.body.user.id, 'ann@example.test', 'Ann']) expectError(await s.anon('POST', '/tokens', { name: 'x', as }, bootstrap), 403, 'forbidden');

    // The secret opens nothing but those two doors.
    for (const [method, route, body] of [
      ['GET', '/bootstrap'], ['GET', '/tasks'], ['GET', '/export'], ['GET', '/tokens'], ['GET', '/me'], ['GET', '/users'],
      ['POST', '/tasks', { title: 'x' }], ['PATCH', '/workspace', { name: 'x' }], ['DELETE', `/tokens/${made.body.api_token.id}`], ['POST', '/samples/clear'],
    ] as const) {
      expectError(await s.anon(method, route, body, bootstrap), 401, 'unauthenticated');
    }
    for (const headers of [{ authorization: 'Bearer wrong-secret' }, {}] as Record<string, string>[]) {
      expectError(await s.anon('POST', '/tokens', { name: 'x', as: 'claude' }, headers), 401, 'unauthenticated');
    }
    const off = server({ env: { environment: 'production', bootstrapSecret: null } });
    expectError(await off.anon('POST', '/tokens', { name: 'x', as: 'claude' }, bootstrap), 401, 'unauthenticated');
  });

  it('records when a token was last used, at most once every ten minutes', async () => {
    let globalWrites = 0;
    class Counting extends MemoryStore {
      async set<T>(key: string, value: T, cond?: WriteCondition): Promise<boolean> {
        if (key === KEY.global) globalWrites++;
        return super.set(key, value, cond);
      }
    }
    const w = await world({ store: new Counting() });
    const lastUsed = async () => (await w.ann('GET', '/tokens')).body.tokens[0].last_used_at;
    expect(await lastUsed()).toBeNull();

    globalWrites = 0;
    for (let i = 0; i < 25; i++) expect((await w.claude('GET', '/me')).status).toBe(200);
    expect(globalWrites).toBe(1);
    const first = await lastUsed();
    expect(first).not.toBeNull();

    w.advance(9 * 60 * 1000);
    await w.claude('GET', '/me');
    expect(globalWrites).toBe(1);
    w.advance(2 * 60 * 1000);
    await w.claude('GET', '/me');
    expect(globalWrites).toBe(2);
    expect((await lastUsed()) > first).toBe(true);
  });

  it('is kept only as a hash', async () => {
    const w = await world();
    const made = await w.ben('POST', '/tokens', { name: 'Hashed' });
    const store = w.store as MemoryStore;
    for (const key of store.keys()) {
      const text = (await store.getText(key))!;
      expect(text, key).not.toContain(made.body.token);
      expect(text, key).not.toMatch(/fct_[a-z0-9]{40}/);
    }
    const global = (await store.get<any>(KEY.global))!.value;
    expect(global.tokens.find((t: any) => t.id === made.body.api_token.id).hash).toBe(sha256(made.body.token));
  });
});

describe('auth: Google sign-in', () => {
  const profile = (over: Partial<GoogleProfile> = {}): GoogleProfile => ({
    email: 'ann@example.test', name: 'Ann Archer', picture: 'https://images.example.test/ann.png', hd: 'example.test', email_verified: true, ...over,
  });
  const google = (answer: GoogleProfile | Error) =>
    server({
      env: { environment: 'production', googleClientId: 'client-123' },
      verifyGoogle: async (credential) => {
        if (credential !== 'good-credential') throw new Error('bad signature');
        if (answer instanceof Error) throw answer;
        return answer;
      },
    });

  it('is off until a client id is configured', async () => {
    const s = server({ env: { environment: 'production' }, verifyGoogle: async () => profile() });
    expectError(await s.anon('POST', '/auth/google', { credential: 'good-credential' }), 404, 'not_found');
  });

  it('signs in a verified Google Workspace account on an allowed domain', async () => {
    const s = google(profile());
    const res = await s.anon('POST', '/auth/google', { credential: 'good-credential' });
    expect(res.body).toMatchObject({ role: 'owner', user: { email: 'ann@example.test', name: 'Ann Archer', avatar_url: 'https://images.example.test/ann.png', kind: 'human' } });
    expect(res.headers.get('set-cookie')).toContain('facet_session=');
    expect((await s.anon('GET', '/me', undefined, { cookie: s.cookieOf(res) })).status).toBe(200);
  });

  it('refuses a credential Google would not vouch for', async () => {
    const s = google(profile());
    expectError(await s.anon('POST', '/auth/google', { credential: 'forged' }), 401, 'unauthenticated');
    expectError(await s.anon('POST', '/auth/google', {}), 422, 'invalid');
    expectError(await s.anon('POST', '/auth/google', { credential: 42 }), 422, 'invalid');
    expect(await s.store.get(KEY.global)).toBeNull();
  });

  it('refuses an unverified address', async () => {
    for (const email_verified of [false, 'true' as never, undefined as never]) {
      const res = await google(profile({ email_verified })).anon('POST', '/auth/google', { credential: 'good-credential' });
      expectError(res, 403, 'forbidden');
      expect(res.headers.get('set-cookie')).toBeNull();
    }
  });

  it('refuses a personal Google account, even one opened with a work address', async () => {
    for (const hd of [null, '', 'elsewhere.test', 'example.test.elsewhere.test']) {
      const s = google(profile({ hd }));
      const res = await s.anon('POST', '/auth/google', { credential: 'good-credential' });
      expectError(res, 403, 'forbidden');
      expect(res.body.error.message).toBe('Sign in with your work Google account.');
      expect(res.headers.get('set-cookie')).toBeNull();
      expect(await s.store.get(KEY.global)).toBeNull();
    }
    // The domain is compared without regard to capitals.
    expect((await google(profile({ hd: 'Example.TEST' })).anon('POST', '/auth/google', { credential: 'good-credential' })).status).toBe(200);
  });

  it('refuses a Workspace account from a domain that is not allowed', async () => {
    const res = await google(profile({ email: 'mallory@elsewhere.test', hd: 'elsewhere.test' })).anon('POST', '/auth/google', { credential: 'good-credential' });
    expectError(res, 403, 'forbidden');
    expect(res.body.error.message).toBe('Holon is only open to people with an email address at example.test.');
  });
});

describe('auth: which environment a request belongs to', () => {
  const site = { siteUrl: 'https://tasks.example.test' };

  it('is production only on the site\'s own address', () => {
    expect(environmentFor('tasks.example.test', site)).toBe('production');
    expect(environmentFor('TASKS.example.test:443', site)).toBe('production');
    expect(environmentFor('other.example.test', { ...site, prodHosts: 'other.example.test, https://third.example.test/' })).toBe('production');
    expect(environmentFor('third.example.test', { ...site, prodHosts: 'other.example.test, https://third.example.test/' })).toBe('production');
  });

  it('treats every other deployed address as a preview, so it gets preview data', () => {
    for (const host of [
      'deploy-preview-12--tasks.netlify.app', 'feature-branch--tasks.netlify.app', '65f0c0ffee--tasks.netlify.app',
      'tasks.example.test.evil.example.test', 'evil-tasks.example.test', 'example.test', '',
    ]) {
      expect(environmentFor(host, site), host).toBe('preview');
    }
    expect(environmentFor('tasks.example.test', {})).toBe('preview'); // no known production address: nothing is production
    expect(environmentFor('tasks.example.test', { siteUrl: '', prodHosts: ' , ' })).toBe('preview');
  });

  it('is local under netlify dev and on localhost', () => {
    expect(environmentFor('localhost:8910', site)).toBe('local');
    expect(environmentFor('127.0.0.1:8910', site)).toBe('local');
    expect(environmentFor('tasks.example.test', { ...site, netlifyDev: true })).toBe('local');
    expect(environmentFor('localhost.example.test', site)).toBe('preview');
  });

  it('the function entry applies it, and refuses to run deployed without a session secret', async () => {
    const config = async (url: string, siteUrl?: string) => {
      const res = await handler(new Request(url), { site: { url: siteUrl } } as never);
      return { status: res.status, body: await res.json() };
    };
    vi.stubEnv('NETLIFY_DEV', '');
    vi.stubEnv('SESSION_SECRET', '');
    vi.stubEnv('FACET_PROD_HOSTS', '');
    expect((await config('http://localhost:8910/api/v1/config')).body).toMatchObject({ environment: 'local', dev_login: true });

    const unset = await config('https://deploy-preview-3--tasks.netlify.app/api/v1/config', 'https://tasks.example.test');
    expect(unset.status).toBe(500);
    expect(unset.body.error.message).toBe('The server is not set up yet: SESSION_SECRET is missing.');

    vi.stubEnv('SESSION_SECRET', 'a-secret-for-this-test');
    expect((await config('https://deploy-preview-3--tasks.netlify.app/api/v1/config', 'https://tasks.example.test')).body).toMatchObject({ environment: 'preview', dev_login: false });
    expect((await config('https://tasks.example.test/api/v1/config', 'https://tasks.example.test')).body).toMatchObject({ environment: 'production', dev_login: false });
    // Dev sign-in is not reachable on a deployed address.
    const dev = await handler(
      new Request('https://tasks.example.test/api/v1/auth/dev', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"email":"ann@example.test","name":"Ann"}' }),
      { site: { url: 'https://tasks.example.test' } } as never,
    );
    expect(dev.status).toBe(404);
  });

  it('reads an on/off setting, and will not guess at a typing mistake', () => {
    for (const unset of [undefined, null, '', '   ']) {
      expect(onOffSetting(unset, true)).toBe(true);
      expect(onOffSetting(unset, false)).toBe(false);
    }
    for (const on of ['on', 'ON', ' true ', '1', 'yes']) expect(onOffSetting(on, false), on).toBe(true);
    for (const off of ['off', 'OFF', ' false ', '0', 'no']) expect(onOffSetting(off, true), off).toBe(false);
    for (const unclear of ['of', 'offf', 'none', 'disabled', '2', 'on off']) expect(onOffSetting(unclear, true), unclear).toBeNull();
  });

  it('the function entry reads FACET_STARTER_CONTENT: off starts a workspace empty, unset loads the examples, a mistake stops the site', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'facet-starter-'));
    try {
      /** A fresh copy of the function entry, as a newly started site would have, with its own local data folder. */
      const site = async (setting: string, folder: string) => {
        vi.resetModules();
        vi.stubEnv('NETLIFY_DEV', '');
        vi.stubEnv('FACET_ALLOWED_DOMAINS', 'example.test');
        vi.stubEnv('FACET_LOCAL_DATA', path.join(dir, folder));
        vi.stubEnv('FACET_STARTER_CONTENT', setting);
        const { default: entry } = await import('../netlify/functions/api.mts');
        return (route: string, init: RequestInit = {}) => entry(new Request(`http://localhost:8910/api/v1${route}`, init), { site: {} } as never);
      };
      /** Signs the first person in and returns what the app then loads for them. */
      const firstSignIn = async (call: Awaited<ReturnType<typeof site>>) => {
        const signedIn = await call('/auth/dev', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"email":"ann@example.test","name":"Ann"}' });
        expect(signedIn.status).toBe(200);
        const cookie = (signedIn.headers.get('set-cookie') ?? '').split(';')[0];
        return (await call('/bootstrap', { headers: { cookie } })).json() as Promise<any>;
      };
      const counts = (boot: any) => [boot.properties.length, boot.templates.length, boot.views.length, boot.tasks.length];

      const empty = await firstSignIn(await site('off', 'empty'));
      expect(empty.role).toBe('owner');
      expect(counts(empty)).toEqual([0, 0, 0, 0]);
      expect(empty.users.map((u: any) => u.kind).sort()).toEqual(['agent', 'human']);

      // Left unset, the site behaves as it always has: the first person in gets the example content.
      const seeded = await firstSignIn(await site('', 'seeded'));
      for (const count of counts(seeded)) expect(count).toBeGreaterThan(0);

      const mistake = await (await site('of', 'mistake'))('/config');
      expect(mistake.status).toBe(500);
      expect((await mistake.json()).error.message).toBe('The server is not set up yet: FACET_STARTER_CONTENT must be "on" or "off".');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('me and the workspace', () => {
  it('renames the caller', async () => {
    const w = await world();
    expect((await w.ben('PATCH', '/me', { name: '  Benjamin   B. ' })).body).toMatchObject({ role: 'member', me: { id: w.ben.id, name: 'Benjamin B.' } });
    expect((await w.ann('GET', '/users')).body.users.find((u: any) => u.id === w.ben.id).name).toBe('Benjamin B.');
    expectError(await w.ben('PATCH', '/me', { name: '' }), 422, 'invalid');
    expectError(await w.ben('PATCH', '/me', { name: 'x'.repeat(121) }), 422, 'invalid');
    expectError(await w.ben('PATCH', '/me', {}), 422, 'invalid');
  });

  it('lets only the owner change workspace settings', async () => {
    const w = await world();
    for (const who of [w.ben, w.claude]) {
      const res = await who('PATCH', '/workspace', { name: 'Taken over', allowed_domains: ['evil.example.test'] });
      expectError(res, 403, 'forbidden');
    }
    const res = await w.ann('PATCH', '/workspace', { name: ' New name ', timezone: 'Europe/London', week_starts_on: 1 });
    expect(res.body.workspace).toMatchObject({ name: 'New name', timezone: 'Europe/London', week_starts_on: 1, allowed_domains: ['example.test'] });
    expect((await w.ben('GET', '/bootstrap')).body.workspace.name).toBe('New name');

    for (const bad of [{ name: '' }, { timezone: 'Mars/Olympus' }, { week_starts_on: 2 }, { week_starts_on: '1' }, { allowed_domains: 'example.test' }, { allowed_domains: ['not a domain'] }, { allowed_domains: ['ok.test', 42] }]) {
      expectError(await w.ann('PATCH', '/workspace', bad), 422, 'invalid');
    }
    expect((await w.ann('GET', '/bootstrap')).body.workspace).toMatchObject({ name: 'New name', timezone: 'Europe/London', week_starts_on: 1 });
  });

  it('works out today in the workspace\'s time zone, unless the caller says', async () => {
    const w = await world();
    expect((await w.ann('GET', '/bootstrap')).body.today).toBe('2026-03-04');
    expect((await w.ann('GET', '/bootstrap?today=2026-07-01')).body.today).toBe('2026-07-01');
    expect((await w.ann('GET', '/bootstrap?today=not-a-date')).body.today).toBe('2026-03-04');
    expect((await w.ann('GET', '/bootstrap?today=2026-02-31')).body.today).toBe('2026-03-04');
    // 9 am in Chicago is already the next morning in Auckland.
    await w.ann('PATCH', '/workspace', { timezone: 'Pacific/Auckland' });
    expect((await w.ann('GET', '/bootstrap')).body.today).toBe('2026-03-05');
  });
});

// ---------------------------------------------------------------- visibility

describe('visibility: a private task', () => {
  /** Every by-id request a person could try against a task, as [method, route, body]. */
  const byId = (id: string, own: string): [string, string, unknown?][] => [
    ['GET', `/tasks/${id}`],
    ['PATCH', `/tasks/${id}`, { title: 'Hijacked' }],
    ['PATCH', `/tasks/${id}`, { sharing: { mode: 'workspace' } }],
    ['PATCH', `/tasks/${id}`, { assignee_id: '@me' }],
    ['PATCH', `/tasks/${id}`, { status: 'complete' }],
    ['PATCH', `/tasks/${id}`, { notes: 'Overwritten' }],
    ['PATCH', `/tasks/${id}`, {}],
    ['POST', `/tasks/${id}/move`, { parent_id: null }],
    ['POST', `/tasks/${id}/move`, { parent_id: own }],
    ['POST', `/tasks/${id}/move`, { first: true }],
    ['POST', `/tasks/${id}/duplicate`, {}],
    ['DELETE', `/tasks/${id}`],
    ['GET', `/tasks/${id}/notes`],
    ['GET', `/tasks/${id}/events`],
    ['POST', `/tasks/${id}/comments`, { body: 'Hello?' }],
    ['GET', `/tasks/${id}/calendar`],
    ['POST', `/tasks/${id}/calendar`],
    ['POST', `/tasks/${id}/restore`],
    ['DELETE', `/tasks/${id}/purge`],
    ['POST', '/tasks', { title: 'Planted child', parent_id: id }],
    ['POST', `/tasks/${own}/move`, { parent_id: id }],
  ];
  const NOWHERE = 't_nosuchtask2222';

  it('is absent from everything another person, or the agent, can ask for', async () => {
    const w = await world();
    const secret = await w.task(w.ann, { title: 'ZEBRA private plan', notes: 'ZEBRA notes body', due_date: '2026-03-10', status: 'in_progress' });
    await w.ann('POST', `/tasks/${secret.id}/comments`, { body: 'ZEBRA comment' });
    const before = JSON.stringify([await w.ann('GET', `/tasks/${secret.id}`), await w.ann('GET', `/tasks/${secret.id}/events`)].map((r) => r.body));
    const zebraFilter = asQuery(or({ field: 'title', op: 'contains', value: 'zebra' }, { field: 'due_date', op: 'is', value: '2026-03-10' }, { field: 'has_notes', op: 'is_true' }));

    for (const who of [w.ben, w.cat, w.claude]) {
      const own = await w.task(who, { title: 'My own task' });

      // Every way of listing.
      const lists = [
        '/bootstrap', '/tasks', '/tasks?include_closed=true', '/tasks?q=zebra', '/tasks?q=ZEBRA%20notes', '/tasks?parent=none', '/tasks?status=in_progress',
        '/tasks?due=next_7_days', '/tasks?assignee=none&include_closed=true', `/tasks?filter=${zebraFilter}`, `/tasks?parent=${secret.id}`, `/tasks?ancestor=${secret.id}`,
        '/tasks?sort=title:asc&limit=5000', '/export', '/trash',
      ];
      for (const route of lists) {
        const res = await who('GET', route);
        expect(res.status, route).toBe(200);
        expect(res.text, route).not.toContain(secret.id);
      }
      const queried = await who('POST', '/tasks/query', { q: 'zebra', include_closed: true, filter: or({ field: 'title', op: 'contains', value: 'ZEBRA' }) });
      expect(queried.body).toEqual({ tasks: [], total: 0 });

      // Every request that names it: exactly the answer a task that does not exist gets.
      for (const [method, route, body] of byId(secret.id, own.id)) {
        const res = await who(method, route, body);
        const baseline = await who(method, route.replace(secret.id, NOWHERE), JSON.parse(JSON.stringify(body ?? null).replace(secret.id, NOWHERE)) ?? undefined);
        expect(res.status, `${method} ${route}`).toBe(404);
        expect(res.body.error.code).toBe('not_found');
        expect(res.text.replaceAll(secret.id, NOWHERE), `${method} ${route}`).toBe(baseline.text);
      }

      // Nothing this person was ever sent mentions it.
      expect(who.log.join('\n')).not.toContain('ZEBRA');
    }

    // And none of those attempts changed anything.
    const after = JSON.stringify([await w.ann('GET', `/tasks/${secret.id}`), await w.ann('GET', `/tasks/${secret.id}/events`)].map((r) => r.body));
    expect(after).toBe(before);
    expect((await w.ann('GET', `/tasks/${secret.id}`)).body).toMatchObject({
      task: { title: 'ZEBRA private plan', status: 'in_progress', sharing: null, parent_id: null, assignee_id: null, comment_count: 1, child_count: 0, deleted_at: null, calendar_sent_at: null },
      notes: 'ZEBRA notes body',
      children: [],
    });
    expect(titles((await w.ann('GET', '/tasks?q=zebra&include_closed=true')).body.tasks)).toEqual(['ZEBRA private plan']);
    expect(titles((await w.ann('GET', '/tasks?q=Hijacked&include_closed=true')).body.tasks)).toEqual([]);
  });

  it("is just as hidden from the workspace owner when it is a member's", async () => {
    const w = await world();
    const secret = await w.task(w.ben, { title: 'ZEBRA of Ben', notes: 'ZEBRA notes body' });
    const own = await w.task(w.ann, { title: "Ann's own" });
    expect(await w.visibleIds(w.ann)).not.toContain(secret.id);
    for (const [method, route, body] of byId(secret.id, own.id)) {
      expectError(await w.ann(method, route, body), 404, 'not_found');
    }
    expect((await w.ann('GET', '/export')).text).not.toContain('ZEBRA');
    expect(await w.get(w.ben, secret.id)).toMatchObject({ title: 'ZEBRA of Ben', sharing: null, deleted_at: null, comment_count: 0 });
  });

  it('stays hidden in the trash, where only its creator can restore or purge it', async () => {
    const w = await world();
    const secret = await w.task(w.ben, { title: 'ZEBRA deleted by Ben', notes: 'ZEBRA notes' });
    expect((await w.ben('DELETE', `/tasks/${secret.id}`)).body.removed).toEqual([secret.id]);

    for (const who of [w.ann, w.cat, w.claude]) {
      const trash = await who('GET', '/trash');
      expect(trash.status).toBe(200);
      expect(trash.text).not.toContain('ZEBRA');
      expectError(await who('POST', `/tasks/${secret.id}/restore`), 404, 'not_found');
      expectError(await who('DELETE', `/tasks/${secret.id}/purge`), 404, 'not_found');
      expectError(await who('GET', `/tasks/${secret.id}`), 404, 'not_found');
    }
    expect(ids((await w.ben('GET', '/trash')).body.tasks)).toEqual([secret.id]);
    expect((await w.ben('POST', `/tasks/${secret.id}/restore`)).body.task).toMatchObject({ id: secret.id, deleted_at: null });
    expect(await w.get(w.ann, secret.id)).toBeNull();
  });

  it('answers odd ids with "no such task", never with someone else\'s document', async () => {
    const w = await world();
    for (const id of ['..%2F..%2Fglobal', '%2e%2e', 'global', `..%2Fdata`, '%00', 'a'.repeat(300), '*', w.workspaceId, w.ann.id]) {
      for (const tail of ['', '/notes', '/events', '/calendar']) {
        const res = await w.ben('GET', `/tasks/${id}${tail}`);
        expect(res.status, `${id}${tail}`).toBe(404);
        expect(res.text).not.toContain('ann@example.test');
      }
    }
  });
});

describe('visibility: ways a task becomes visible', () => {
  it('appears when shared by name, assigned, or shared with the workspace, and disappears again', async () => {
    const w = await world();
    const t = await w.task(w.ann, { title: 'Now you see it' });
    const sees = async () => ({ ben: !!(await w.get(w.ben, t.id)), cat: !!(await w.get(w.cat, t.id)), claude: !!(await w.get(w.claude, t.id)) });
    expect(await sees()).toEqual({ ben: false, cat: false, claude: false });

    await w.ann('PATCH', `/tasks/${t.id}`, { sharing: share(w.ben.id) });
    expect(await sees()).toEqual({ ben: true, cat: false, claude: false });
    expect(await w.visibleIds(w.ben)).toContain(t.id);
    expect(ids((await w.ben('GET', '/tasks?q=now%20you%20see')).body.tasks)).toEqual([t.id]);

    await w.ann('PATCH', `/tasks/${t.id}`, { sharing: PRIVATE, assignee_id: 'cat@example.test' });
    expect(await sees()).toEqual({ ben: false, cat: true, claude: false });

    await w.ann('PATCH', `/tasks/${t.id}`, { sharing: WORKSPACE, assignee_id: null });
    expect(await sees()).toEqual({ ben: true, cat: true, claude: false }); // the workspace is its people, not the agent

    await w.ann('PATCH', `/tasks/${t.id}`, { sharing: share('Claude') });
    expect(await sees()).toEqual({ ben: false, cat: false, claude: true });

    await w.ann('PATCH', `/tasks/${t.id}`, { sharing: null });
    expect(await sees()).toEqual({ ben: false, cat: false, claude: false });
    expect(await w.visibleIds(w.ben)).not.toContain(t.id);
  });

  it('reaches a subtask that follows its parent, in each of those ways', async () => {
    const w = await world();
    const cases: [Record<string, unknown>, { ben: boolean; cat: boolean; claude: boolean }][] = [
      [{ sharing: share(w.ben.id) }, { ben: true, cat: false, claude: false }],
      [{ assignee_id: w.ben.id }, { ben: true, cat: false, claude: false }],
      [{ sharing: WORKSPACE }, { ben: true, cat: true, claude: false }],
      [{ assignee_id: 'Claude' }, { ben: false, cat: false, claude: true }],
      [{}, { ben: false, cat: false, claude: false }],
    ];
    for (const [setting, expected] of cases) {
      const parent = await w.task(w.ann, { title: 'Parent', ...setting, children: [{ title: 'Child', children: [{ title: 'Grandchild', notes: 'Deep notes' }] }] });
      const family = (await w.ann('GET', `/tasks?ancestor=${parent.id}`)).body.tasks;
      expect(family).toHaveLength(2);
      for (const member of family) {
        expect(member.sharing).toBeNull();
        expect({ ben: !!(await w.get(w.ben, member.id)), cat: !!(await w.get(w.cat, member.id)), claude: !!(await w.get(w.claude, member.id)) }, JSON.stringify(setting)).toEqual(expected);
      }
      const grandchild = family.find((t: any) => t.title === 'Grandchild');
      expect((await w.ben('GET', `/tasks/${grandchild.id}/notes`)).status).toBe(expected.ben ? 200 : 404);
    }
  });

  it('keeps a private subtask hidden under a shared parent, with everything beneath it', async () => {
    const w = await world();
    const parent = await w.task(w.ann, { title: 'Shared project', sharing: WORKSPACE });
    const open = await w.task(w.ann, { title: 'Open step', parent_id: parent.id });
    const secret = await w.task(w.ann, { title: 'ZEBRA private step', parent_id: parent.id, sharing: PRIVATE, notes: 'ZEBRA notes' });
    const below = await w.task(w.ann, { title: 'ZEBRA under the private step', parent_id: secret.id });

    for (const who of [w.ben, w.cat]) {
      expect(await w.get(who, secret.id)).toBeNull();
      expect(await w.get(who, below.id)).toBeNull();
      const detail = (await who('GET', `/tasks/${parent.id}`)).body;
      expect(ids(detail.children)).toEqual([open.id]);
      // The counts a person is shown cover only what that person can see.
      expect(detail.task).toMatchObject({ child_count: 1, open_child_count: 1 });
      expect(ids((await who('GET', `/tasks?ancestor=${parent.id}&include_closed=true`)).body.tasks)).toEqual([open.id]);
      expect(ids((await who('GET', `/tasks?parent=${secret.id}`)).body.tasks)).toEqual([]);
      expectError(await who('GET', `/tasks/${secret.id}/notes`), 404, 'not_found');
      expect(who.log.join('\n')).not.toContain('ZEBRA');
    }
    expect((await w.ann('GET', `/tasks/${parent.id}`)).body.task.child_count).toBe(2);
  });

  it('shows the agent a task assigned to it with its subtasks, and not the parent above', async () => {
    const w = await world();
    const parent = await w.task(w.ann, { title: 'ZEBRA parent project', sharing: WORKSPACE, notes: 'ZEBRA parent notes' });
    const sibling = await w.task(w.ann, { title: 'ZEBRA sibling', parent_id: parent.id });
    const mine = await w.task(w.ann, { title: 'Draft the summary', parent_id: parent.id, assignee_id: 'claude', notes: 'What to cover' });
    const sub = await w.task(w.ann, { title: 'Collect the numbers', parent_id: mine.id });
    const subSub = await w.task(w.ann, { title: 'Check the totals', parent_id: sub.id });

    const visible = await w.visibleIds(w.claude);
    expect(visible).toEqual(expect.arrayContaining([mine.id, sub.id, subSub.id]));
    expect(visible).not.toContain(parent.id);
    expect(visible).not.toContain(sibling.id);
    expectError(await w.claude('GET', `/tasks/${parent.id}`), 404, 'not_found');
    expectError(await w.claude('GET', `/tasks/${sibling.id}`), 404, 'not_found');

    const detail = (await w.claude('GET', `/tasks/${mine.id}`)).body;
    expect(detail.task).toMatchObject({ depth: 1, parent_id: parent.id, path: [{ id: parent.id, title: null }], child_count: 1 });
    expect(detail.notes).toBe('What to cover');
    expect(ids(detail.children)).toEqual([sub.id]);
    expect(detail.ancestors).toEqual([]);
    expect((await w.claude('GET', `/tasks/${subSub.id}`)).body.task.path).toEqual([{ id: parent.id, title: null }, { id: mine.id, title: 'Draft the summary' }, { id: sub.id, title: 'Collect the numbers' }]);
    expect(ids((await w.claude('GET', `/tasks/${subSub.id}`)).body.ancestors)).toEqual([mine.id, sub.id]);

    // For Claude the task is the top of the tree, even though it has a parent.
    const top = ids((await w.claude('GET', '/tasks?parent=none')).body.tasks);
    expect(top).toContain(mine.id);
    expect(top).not.toContain(sub.id);
    expect(ids((await w.claude('GET', '/tasks?assignee=me')).body.tasks)).toContain(mine.id);

    // Claude can work on it: add a subtask, comment, close it.
    const added = await w.claude('POST', '/tasks', { title: 'Write it up', parent_id: mine.id });
    expect(added.status).toBe(201);
    expect((await w.claude('POST', `/tasks/${mine.id}/comments`, { body: 'Started.' })).status).toBe(201);
    expect((await w.claude('PATCH', `/tasks/${sub.id}`, { status: 'complete' })).body.task.status).toBe('complete');
    // Ann sees what Claude did.
    expect(await w.get(w.ann, added.body.task.id)).toMatchObject({ owner_id: w.claude.id, title: 'Write it up' });

    expect(w.claude.log.join('\n')).not.toContain('ZEBRA');
  });
});

describe('visibility: what a person may do to a task they can see but did not create', () => {
  it('lets them work on it, but not change who sees it, move it elsewhere, or delete it', async () => {
    const w = await world();
    const project = await w.task(w.ann, { title: "Ann's project", sharing: WORKSPACE });
    const step = await w.task(w.ann, { title: "Ann's step", parent_id: project.id, notes: 'Original notes' });
    const bens = await w.task(w.ben, { title: "Ben's own project", sharing: WORKSPACE });

    for (const sharing of [PRIVATE, share(w.ben.id), WORKSPACE, null]) {
      const res = await w.ben('PATCH', `/tasks/${project.id}`, sharing === WORKSPACE ? { sharing: PRIVATE, title: 'Sneaked through' } : { sharing });
      expectError(res, 403, 'forbidden');
    }
    expectError(await w.ben('PATCH', `/tasks/${step.id}`, { sharing: PRIVATE }), 403, 'forbidden');
    expectError(await w.ben('DELETE', `/tasks/${project.id}`), 403, 'forbidden');
    expectError(await w.ben('DELETE', `/tasks/${step.id}`), 403, 'forbidden');
    for (const parent_id of [bens.id, null]) expectError(await w.ben('POST', `/tasks/${step.id}/move`, { parent_id }), 403, 'forbidden');
    // A PATCH is not a back door for moving.
    expectError(await w.ben('PATCH', `/tasks/${step.id}`, { parent_id: bens.id, title: 'Moved by patch' }), 422, 'invalid');
    expectError(await w.ann('PATCH', `/tasks/${step.id}`, { parent_id: null, title: 'Moved by patch' }), 422, 'invalid');
    // Sending back the parent it already has is not a move, so it is let through.
    expect((await w.ann('PATCH', `/tasks/${step.id}`, { parent_id: project.id })).status).toBe(200);

    expect(await w.get(w.ann, project.id)).toMatchObject({ title: "Ann's project", sharing: WORKSPACE, deleted_at: null });
    expect(await w.get(w.ann, step.id)).toMatchObject({ title: "Ann's step", sharing: null, parent_id: project.id, deleted_at: null });
    expect(await w.get(w.cat, step.id)).not.toBeNull();

    // What Ben may do.
    expect((await w.ben('PATCH', `/tasks/${step.id}`, { title: 'Renamed by Ben', status: 'in_progress', assignee_id: '@me' })).body.task).toMatchObject({ title: 'Renamed by Ben', status: 'in_progress', assignee_id: w.ben.id });
    expect((await w.ben('POST', `/tasks/${step.id}/comments`, { body: 'On it.' })).status).toBe(201);
    expect((await w.ben('POST', `/tasks/${step.id}/move`, { first: true })).status).toBe(200);
    const copy = await w.ben('POST', `/tasks/${step.id}/duplicate`, {});
    expect(copy.body.task).toMatchObject({ owner_id: w.ben.id, title: 'Renamed by Ben (copy)' });
  });

  it('gives them no way to restore or purge it once its creator has trashed it', async () => {
    const w = await world();
    const project = await w.task(w.ben, { title: "Ben's shared project", sharing: WORKSPACE, notes: 'Keep these' });
    await w.ben('DELETE', `/tasks/${project.id}`);
    expectError(await w.cat('POST', `/tasks/${project.id}/restore`), 404, 'not_found');
    expectError(await w.cat('DELETE', `/tasks/${project.id}/purge`), 404, 'not_found');
    expect(ids((await w.cat('GET', '/trash')).body.tasks)).not.toContain(project.id);
    // The workspace owner could see it while it was live, so she can bring it back.
    expect(ids((await w.ann('GET', '/trash')).body.tasks)).toContain(project.id);
    expect((await w.ann('POST', `/tasks/${project.id}/restore`)).status).toBe(200);
    expect((await w.ben('GET', `/tasks/${project.id}`)).body.notes).toBe('Keep these');
  });

  it('does not let the workspace owner reach past what she can see', async () => {
    const w = await world();
    const shared = await w.task(w.ben, { title: "Ben's shared", sharing: WORKSPACE });
    const hidden = await w.task(w.ben, { title: "Ben's ZEBRA", parent_id: shared.id, sharing: PRIVATE });
    // She may manage the task she can see…
    expect((await w.ann('PATCH', `/tasks/${shared.id}`, { sharing: share(w.ann.id) })).status).toBe(200);
    // …but the private one under it is still not hers to find.
    for (const [method, route, body] of [['GET', `/tasks/${hidden.id}`], ['PATCH', `/tasks/${hidden.id}`, { sharing: WORKSPACE }], ['DELETE', `/tasks/${hidden.id}`]] as const) {
      expectError(await w.ann(method, route, body), 404, 'not_found');
    }
    expect(w.ann.log.join('\n')).not.toContain('ZEBRA');
  });
});

describe('visibility: a visible task under a hidden parent', () => {
  async function setUp() {
    const w = await world();
    const client = await w.property(w.ann, { name: 'ZQ Client', type: 'text' });
    const stage = await w.property(w.ann, { name: 'ZQ Stage', type: 'text' });
    const top = await w.task(w.ann, { title: 'ZEBRA TOP SECRET', notes: 'ZEBRA top notes', props: { 'ZQ Client': 'Acme' } });
    const parent = await w.task(w.ann, { title: 'ZEBRA HIDDEN PARENT', parent_id: top.id, props: { 'ZQ Stage': 'ZEBRA stage value' }, due_date: '2026-03-09' });
    const child = await w.task(w.ann, { title: 'Handed to Ben', parent_id: parent.id, assignee_id: w.ben.id, status: 'blocked', due_date: '2026-03-10', props: { 'ZQ Stage': 'Ben can see this' } });
    const grandchild = await w.task(w.ann, { title: 'Under the handed task', parent_id: child.id, status: 'blocked' });
    return { w, client, stage, top, parent, child, grandchild };
  }

  it("never sends the hidden parent's title, in any response", async () => {
    const { w, top, parent, child, grandchild } = await setUp();
    const view = await w.ben('POST', '/views', { name: 'Blocked', config: { filter: and({ field: 'status', op: 'is', value: 'blocked' }), hierarchy: 'tree' } });

    // Reads of every kind…
    for (const route of [
      '/bootstrap', '/tasks', '/tasks?include_closed=true', `/tasks/${child.id}`, `/tasks/${grandchild.id}`, `/tasks/${child.id}/events`, `/tasks/${child.id}/notes`,
      `/tasks?parent=${parent.id}`, `/tasks?ancestor=${top.id}`, `/tasks?ancestor=${parent.id}`, '/tasks?parent=none', '/tasks?q=zebra', '/tasks?q=hidden', '/export',
      `/views/${view.body.view.id}/tasks`, `/tasks?view=${view.body.view.id}`, `/tasks/${child.id}/calendar`, '/trash',
    ]) {
      expect((await w.ben('GET', route)).status, route).toBe(200);
    }
    // …and changes, whose answers carry tasks too.
    expect((await w.ben('PATCH', `/tasks/${child.id}`, { title: 'Renamed by Ben', notes: 'Ben was here' })).status).toBe(200);
    expect((await w.ben('POST', `/tasks/${child.id}/comments`, { body: 'Where does this sit?' })).status).toBe(201);
    expect((await w.ben('POST', `/tasks/${child.id}/move`, { first: true })).status).toBe(200);
    expect((await w.ben('POST', `/tasks/${child.id}/duplicate`, {})).status).toBe(201);
    expect((await w.ben('POST', '/tasks', { title: 'Ben adds a subtask', parent_id: child.id })).status).toBe(201);
    expect((await w.ben('POST', `/tasks/${child.id}/calendar`)).status).toBe(200);
    expect((await w.ben('POST', '/tasks/query', { filter: and({ field: 'ancestor', op: 'is', value: top.id }) })).status).toBe(200);
    // Asking for the parent itself, or a way round to it, gets nowhere.
    expectError(await w.ben('GET', `/tasks/${parent.id}`), 404, 'not_found');
    expectError(await w.ben('GET', `/tasks/${top.id}/notes`), 404, 'not_found');

    const everything = w.ben.log.join('\n');
    expect(everything).not.toContain('ZEBRA');
    expect(everything).toContain(child.id); // the check above was not vacuous: Ben did receive the child
  });

  it('shows where the task sits by id only: titles in path and ctx are null', async () => {
    const { w, top, parent, child, grandchild } = await setUp();
    const detail = (await w.ben('GET', `/tasks/${child.id}`)).body;
    expect(detail.task.path).toEqual([{ id: top.id, title: null }, { id: parent.id, title: null }]);
    expect(detail.task.ctx.base_path).toEqual([{ id: top.id, title: null }, { id: parent.id, title: null }]);
    expect(detail.task).toMatchObject({ depth: 2, parent_id: parent.id });
    expect(detail.ancestors).toEqual([]);
    expect(ids(detail.children)).toEqual([grandchild.id]);

    // The grandchild's parent is visible, so it needs no context of its own; its path still hides the titles above.
    const deep = (await w.ben('GET', `/tasks/${grandchild.id}`)).body;
    expect(deep.task.ctx).toBeUndefined();
    expect(deep.task.path).toEqual([{ id: top.id, title: null }, { id: parent.id, title: null }, { id: child.id, title: 'Handed to Ben' }]);
    expect(ids(deep.ancestors)).toEqual([child.id]);

    // Every task Ben is sent, anywhere: no path or ctx entry for a task he cannot see carries a title.
    const visible = new Set(await w.visibleIds(w.ben));
    for (const t of (await w.ben('GET', '/bootstrap')).body.tasks) {
      for (const entry of [...t.path, ...(t.ctx?.base_path ?? [])]) {
        if (!visible.has(entry.id)) expect(entry.title, `${t.title} leaks the title of ${entry.id}`).toBeNull();
      }
    }
    // Ann, who owns them all, sees the titles.
    expect((await w.ann('GET', `/tasks/${child.id}`)).body.task.path).toEqual([{ id: top.id, title: 'ZEBRA TOP SECRET' }, { id: parent.id, title: 'ZEBRA HIDDEN PARENT' }]);
  });

  it('still resolves inherited values, without sending a hidden value the task overrides', async () => {
    const { w, client, stage, top, child, grandchild } = await setUp();
    const task = (await w.ben('GET', `/tasks/${child.id}`)).body.task;
    expect(task.effective_props).toEqual({ [client.id]: 'Acme', [stage.id]: 'Ben can see this' });
    expect(task.inherited_from).toEqual({ [client.id]: top.id });
    expect(task.ctx.base_props).toEqual({ [client.id]: 'Acme' });
    const below = (await w.ben('GET', `/tasks/${grandchild.id}`)).body.task;
    expect(below.effective_props).toEqual({ [client.id]: 'Acme', [stage.id]: 'Ben can see this' });
    expect(below.inherited_from).toEqual({ [client.id]: top.id, [stage.id]: child.id });
  });

  it('leaves hidden ancestors out of a tree view\'s context rows', async () => {
    const { w, top, parent, child, grandchild } = await setUp();
    const config = { filter: and({ field: 'title', op: 'contains', value: 'Under the handed' }), hierarchy: 'tree' };
    const bensView = (await w.ben('POST', '/views', { name: 'Find it', config })).body.view;
    const annsView = (await w.ann('POST', '/views', { name: 'Find it', config })).body.view;

    const forBen = (await w.ben('GET', `/views/${bensView.id}/tasks`)).body;
    expect(ids(forBen.tasks)).toEqual([grandchild.id]);
    expect(ids(forBen.context)).toEqual([child.id]);
    const forAnn = (await w.ann('GET', `/views/${annsView.id}/tasks`)).body;
    expect(ids(forAnn.tasks)).toEqual([grandchild.id]);
    expect(ids(forAnn.context)).toEqual([top.id, parent.id, child.id]);
  });
});

describe('visibility: answers to changes', () => {
  it('report only tasks the caller can see, even when the change touched others', async () => {
    const w = await world();
    const client = await w.property(w.ann, { name: 'ZQ Client', type: 'select', options: ['Acme', 'Globex'] });
    const project = await w.task(w.ann, { title: 'Shared project', sharing: WORKSPACE, due_date: '2026-03-02', props: { 'ZQ Client': 'Acme' }, recurrence: { freq: 'weekly', mode: 'new_task' } });
    const open = await w.task(w.ann, { title: 'Open step', parent_id: project.id, due_date: '2026-03-03' });
    const secret = await w.task(w.ann, { title: 'ZEBRA private step', parent_id: project.id, sharing: PRIVATE, props: { 'ZQ Client': 'Globex' }, notes: 'ZEBRA notes' });
    const secretChild = await w.task(w.ann, { title: 'ZEBRA beneath', parent_id: secret.id });
    const hiddenIds = [secret.id, secretChild.id];
    const check = (res: Res, label: string) => {
      expect(res.status, `${label}: ${res.text}`).toBeLessThan(300);
      for (const id of hiddenIds) expect(res.text, label).not.toContain(id);
      expect(res.text, label).not.toContain('ZEBRA');
    };

    // Renaming the parent changes the path of every subtask, the private ones included.
    const renamed = await w.ben('PATCH', `/tasks/${project.id}`, { title: 'Shared project, renamed' });
    check(renamed, 'rename');
    expect(ids(renamed.body.tasks).sort()).toEqual([project.id, open.id].sort());

    // A property change flows down to subtasks.
    const reprop = await w.ben('PATCH', `/tasks/${project.id}`, { props: { 'ZQ Client': 'Globex' } });
    check(reprop, 'props');
    expect(ids(reprop.body.tasks).sort()).toEqual([project.id, open.id].sort());

    // Removing an option strips it from every task that used it, including the private step.
    const stripped = await w.ben('PATCH', `/properties/${client.id}`, { options: [{ id: client.options[0].id, label: 'Acme' }] });
    check(stripped, 'option removed');
    expect(ids(stripped.body.tasks).sort()).toEqual([project.id, open.id].sort());
    expect((await w.get(w.ann, secret.id)).props).toEqual({}); // it really was stripped there too

    // Duplicating copies only what the caller can see.
    const copy = await w.ben('POST', `/tasks/${project.id}/duplicate`, {});
    check(copy, 'duplicate');
    expect(titles(copy.body.tasks).sort()).toEqual(['Open step', 'Shared project, renamed (copy)']);

    // Closing a repeating task copies every subtask for the next round, private ones too. Ben hears about his.
    const closed = await w.ben('PATCH', `/tasks/${project.id}`, { status: 'complete', today: '2026-03-02' });
    check(closed, 'recur');
    expect(closed.body.next_due).toBe('2026-03-09');
    expect(titles(closed.body.tasks).sort()).toEqual(['Open step', 'Shared project, renamed', 'Shared project, renamed']);
    // Ann has the full next round, including a fresh copy of her private step.
    const next = (await w.ann('GET', `/tasks?ancestor=${closed.body.spawned.id}`)).body.tasks;
    expect(titles(next).sort()).toEqual(['Open step', 'ZEBRA beneath', 'ZEBRA private step']);
    for (const t of next.filter((x: any) => x.title.startsWith('ZEBRA'))) expect(await w.get(w.ben, t.id)).toBeNull();

    // Deleting the property touches every task that had a value.
    const dropped = await w.ann('DELETE', `/properties/${client.id}`);
    expect(dropped.status).toBe(200);
    check(await w.ben('GET', '/bootstrap'), 'bootstrap');
    expect(w.ben.log.join('\n')).not.toContain('ZEBRA');
  });

  it('say so when the caller\'s own change takes the task out of their sight', async () => {
    const w = await world();
    const task = await w.task(w.ann, { title: 'Private, assigned to Ben', assignee_id: w.ben.id, children: [{ title: 'Its subtask' }] });
    const sub = (await w.ann('GET', `/tasks?parent=${task.id}`)).body.tasks[0];
    expect(await w.get(w.ben, sub.id)).not.toBeNull();

    const res = await w.ben('PATCH', `/tasks/${task.id}`, { assignee_id: w.cat.id });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ task: null, spawned: null, tasks: [] });
    expect(res.body.removed.sort()).toEqual([task.id, sub.id].sort());
    expect(res.text).not.toContain('Private, assigned to Ben');
    // The change did happen.
    expect(await w.get(w.ann, task.id)).toMatchObject({ assignee_id: w.cat.id });
    expect(await w.get(w.cat, task.id)).not.toBeNull();
    expectError(await w.ben('GET', `/tasks/${task.id}`), 404, 'not_found');
  });

  it('list in `removed` only what the caller could see', async () => {
    const w = await world();
    const project = await w.task(w.ann, { title: "Ann's shared project", sharing: WORKSPACE });
    const bensPrivate = await w.task(w.ben, { title: "Ben's ZEBRA step", parent_id: project.id, sharing: PRIVATE });
    const bensOpen = await w.task(w.ben, { title: "Ben's open step", parent_id: project.id });
    expect(await w.get(w.ann, bensPrivate.id)).toBeNull();

    // Deleting the project takes everything under it, including a step Ann cannot see. She is told about what she saw.
    const gone = await w.ann('DELETE', `/tasks/${project.id}`);
    expect(gone.body.removed.sort()).toEqual([project.id, bensOpen.id].sort());
    expect(gone.text).not.toContain(bensPrivate.id);
    expect(await w.get(w.ben, bensPrivate.id)).toBeNull();

    const purged = await w.ann('DELETE', `/tasks/${project.id}/purge`);
    expect(purged.body.removed.sort()).toEqual([project.id, bensOpen.id].sort());
    expect(purged.text).not.toContain(bensPrivate.id);
    expect(w.ann.log.join('\n')).not.toContain('ZEBRA');
  });
});

// ---------------------------------------------------------------- inheritance

describe('inheritance through the API', () => {
  async function setUp() {
    const w = await world();
    const client = await w.property(w.ann, { name: 'ZQ Client', type: 'text' });
    const stage = await w.property(w.ann, { name: 'ZQ Stage', type: 'select', options: [{ label: 'Plan' }, { label: 'Build', color: 'red' }] });
    const [plan, build] = stage.options;
    const parent = await w.task(w.ann, { title: 'Parent', props: { 'zq client': 'Acme', [stage.id]: 'plan' } });
    const child = await w.task(w.ann, { title: 'Child', parent_id: parent.id });
    const grandchild = await w.task(w.ann, { title: 'Grandchild', parent_id: child.id });
    return { w, client, stage, plan, build, parent, child, grandchild };
  }

  it("shows a parent's value on its subtasks, with where it came from", async () => {
    const { w, client, stage, plan, parent, child, grandchild } = await setUp();
    expect(parent.props).toEqual({ [client.id]: 'Acme', [stage.id]: plan.id }); // a name and a label were accepted
    expect(child).toMatchObject({ props: {}, effective_props: { [client.id]: 'Acme', [stage.id]: plan.id }, inherited_from: { [client.id]: parent.id, [stage.id]: parent.id } });
    expect(grandchild.inherited_from).toEqual({ [client.id]: parent.id, [stage.id]: parent.id });
    expect((await w.ann('GET', `/tasks/${parent.id}`)).body.task.inherited_from).toEqual({});
  });

  it("lets a subtask's own value win, an own null block, and props_unset restore", async () => {
    const { w, client, stage, plan, build, parent, child, grandchild } = await setUp();

    const own = await w.ann('PATCH', `/tasks/${child.id}`, { props: { 'ZQ Stage': 'Build' } });
    expect(own.body.task).toMatchObject({ props: { [stage.id]: build.id }, effective_props: { [client.id]: 'Acme', [stage.id]: build.id }, inherited_from: { [client.id]: parent.id } });
    // The answer includes the grandchild, whose inherited value changed with it.
    expect(own.body.tasks.find((t: any) => t.id === grandchild.id)).toMatchObject({ effective_props: { [stage.id]: build.id }, inherited_from: { [stage.id]: child.id, [client.id]: parent.id } });

    const blocked = await w.ann('PATCH', `/tasks/${child.id}`, { props: { [client.id]: null } });
    expect(blocked.body.task.props).toEqual({ [stage.id]: build.id, [client.id]: null });
    expect(blocked.body.task.effective_props).toEqual({ [stage.id]: build.id });
    expect(blocked.body.task.inherited_from).toEqual({});
    expect(blocked.body.tasks.find((t: any) => t.id === grandchild.id).effective_props).toEqual({ [stage.id]: build.id });

    const restored = await w.ann('PATCH', `/tasks/${child.id}`, { props_unset: ['ZQ Client', stage.id] });
    expect(restored.body.task).toMatchObject({ props: {}, effective_props: { [client.id]: 'Acme', [stage.id]: plan.id }, inherited_from: { [client.id]: parent.id, [stage.id]: parent.id } });
    expect(restored.body.tasks.find((t: any) => t.id === grandchild.id).inherited_from).toEqual({ [client.id]: parent.id, [stage.id]: parent.id });
  });

  it('re-resolves when a task moves', async () => {
    const { w, client, stage, plan, parent, child, grandchild } = await setUp();
    const other = await w.task(w.ann, { title: 'Other parent', props: { 'ZQ Client': 'Globex' } });

    const moved = await w.ann('POST', `/tasks/${child.id}/move`, { parent_id: other.id });
    expect(moved.body.task).toMatchObject({ parent_id: other.id, effective_props: { [client.id]: 'Globex' }, inherited_from: { [client.id]: other.id }, path: [{ id: other.id, title: 'Other parent' }] });
    expect(moved.body.task.effective_props[stage.id]).toBeUndefined();
    const reported = new Map<string, any>(moved.body.tasks.map((t: any) => [t.id, t]));
    expect(reported.get(grandchild.id)).toMatchObject({ effective_props: { [client.id]: 'Globex' }, depth: 2 });
    // Both parents are in the answer too: their subtask counts changed.
    expect(reported.get(parent.id)).toMatchObject({ child_count: 0 });
    expect(reported.get(other.id)).toMatchObject({ child_count: 1 });

    const top = await w.ann('POST', `/tasks/${child.id}/move`, { parent_id: null });
    expect(top.body.task).toMatchObject({ parent_id: null, depth: 0, effective_props: {}, inherited_from: {}, path: [] });
    const back = await w.ann('POST', `/tasks/${child.id}/move`, { parent_id: parent.id });
    expect(back.body.task.effective_props).toEqual({ [client.id]: 'Acme', [stage.id]: plan.id });
  });

  it('refuses a property or option that does not exist, and saves nothing', async () => {
    const { w, child } = await setUp();
    for (const props of [{ 'No such property': 1 }, { 'ZQ Stage': 'Ship' }, ['ZQ Stage'], 'ZQ Stage']) {
      expectError(await w.ann('PATCH', `/tasks/${child.id}`, { props, title: 'Should not stick' }), 422, 'invalid');
    }
    expectError(await w.ann('PATCH', `/tasks/${child.id}`, { props_unset: 'ZQ Stage' }), 422, 'invalid');
    expect(await w.get(w.ann, child.id)).toMatchObject({ title: 'Child', props: {} });
  });
});

// ---------------------------------------------------------------- nesting limits

describe('nesting limits through the API', () => {
  async function chain(w: Awaited<ReturnType<typeof world>>, levels: number) {
    const out = [await w.task(w.ann, { title: 'Level 0' })];
    for (let d = 1; d <= levels; d++) out.push(await w.task(w.ann, { title: `Level ${d}`, parent_id: out[d - 1].id }));
    return out;
  }

  it('allows five levels below the top and refuses a sixth, on create', async () => {
    const w = await world();
    const levels = await chain(w, 5);
    expect(levels.map((t) => t.depth)).toEqual([0, 1, 2, 3, 4, 5]);
    const sixth = await w.ann('POST', '/tasks', { title: 'Level 6', parent_id: levels[5].id });
    expectError(sixth, 422, 'invalid');
    expect(sixth.body.error.message).toBe('Tasks nest at most 5 levels deep.');
    expect((await w.ann('GET', `/tasks/${levels[5].id}`)).body.children).toEqual([]);
  });

  it('applies the limit to nested children in one request, creating all or nothing', async () => {
    const w = await world();
    const nest = (n: number, label: string): any => ({ title: `${label} ${n}`, children: n > 0 ? [nest(n - 1, label)] : [] });
    const ok = await w.ann('POST', '/tasks', nest(5, 'ZQ fits'));
    expect(ok.status).toBe(201);
    expect(ok.body.tasks.filter((t: any) => t.title.startsWith('ZQ fits'))).toHaveLength(6);
    expect(Math.max(...ok.body.tasks.map((t: any) => t.depth))).toBe(5);

    expectError(await w.ann('POST', '/tasks', nest(6, 'ZQ too deep')), 422, 'invalid');
    const levels = await chain(w, 3);
    expectError(await w.ann('POST', '/tasks', { title: 'ZQ too deep under 3', parent_id: levels[3].id, children: [{ title: 'd5', children: [{ title: 'd6' }] }] }), 422, 'invalid');
    expect((await w.ann('GET', '/tasks?q=ZQ%20too%20deep')).body.tasks).toEqual([]);
    expect((await w.ann('GET', `/tasks/${levels[3].id}`)).body.children).toEqual([]);
  });

  it('applies the limit on move, counting what the task brings with it', async () => {
    const w = await world();
    const levels = await chain(w, 4);
    const single = await w.task(w.ann, { title: 'Single' });
    const pair = await w.task(w.ann, { title: 'Pair', children: [{ title: 'Pair child' }] });

    expect((await w.ann('POST', `/tasks/${single.id}/move`, { parent_id: levels[4].id })).body.task.depth).toBe(5);
    const refused = await w.ann('POST', `/tasks/${pair.id}/move`, { parent_id: levels[4].id });
    expectError(refused, 422, 'invalid');
    expect(refused.body.error.message).toBe('That would nest tasks more than 5 levels deep.');
    expect(await w.get(w.ann, pair.id)).toMatchObject({ parent_id: null, depth: 0 });
    expect((await w.ann('POST', `/tasks/${pair.id}/move`, { parent_id: levels[3].id })).body.task.depth).toBe(4);
  });

  it('refuses cycles', async () => {
    const w = await world();
    const [top, mid, low] = await chain(w, 2);
    for (const parent_id of [top.id, mid.id, low.id]) expectError(await w.ann('POST', `/tasks/${top.id}/move`, { parent_id }), 422, 'invalid');
    expect(await w.get(w.ann, top.id)).toMatchObject({ parent_id: null });
    expect(await w.get(w.ann, low.id)).toMatchObject({ parent_id: mid.id, depth: 2 });
  });

  it('caps how much one request can create', async () => {
    const w = await world();
    const many = { title: 'ZQ bulk', children: Array.from({ length: 500 }, (_, i) => ({ title: `ZQ bulk ${i}` })) };
    expectError(await w.ann('POST', '/tasks', many), 422, 'invalid');
    expect((await w.ann('GET', '/tasks?q=ZQ%20bulk')).body.total).toBe(0);
    many.children.pop();
    expect((await w.ann('POST', '/tasks', many)).status).toBe(201);
    expect((await w.ann('GET', '/tasks?q=ZQ%20bulk&limit=5000')).body.total).toBe(500);
  });
});

// ---------------------------------------------------------------- recurrence

describe('recurrence through the API', () => {
  async function setUp(recurrence: Record<string, unknown>) {
    const w = await world();
    const task = await w.task(w.ann, {
      title: 'ZQ weekly review',
      due_date: '2026-03-02',
      notes: 'Agenda',
      recurrence: { freq: 'weekly', ...recurrence },
      children: [{ title: 'ZQ gather', due_date: '2026-03-01', status: 'complete', notes: 'Sources' }, { title: 'ZQ write', due_date: '2026-03-03' }],
    });
    const children = async (id: string) => (await w.ann('GET', `/tasks?parent=${id}&include_closed=true`)).body.tasks;
    return { w, task, children };
  }

  it('new_task mode: closes this one and returns the next, with its subtasks reopened and shifted', async () => {
    const { w, task, children } = await setUp({ mode: 'new_task' });
    expect(task.recurrence).toEqual({ freq: 'weekly', interval: 1, mode: 'new_task', anchor: 'schedule' });

    const res = await w.ann('PATCH', `/tasks/${task.id}`, { status: 'complete', today: '2026-03-02' });
    expect(res.status).toBe(200);
    expect(res.body.next_due).toBe('2026-03-09');
    expect(res.body.task).toMatchObject({ id: task.id, status: 'complete', recurrence: null, due_date: '2026-03-02', occurrence: 1 });
    expect(res.body.spawned).toMatchObject({ title: 'ZQ weekly review', status: 'not_started', due_date: '2026-03-09', occurrence: 2, series_id: res.body.task.series_id, child_count: 2, open_child_count: 2 });
    expect(res.body.spawned.id).not.toBe(task.id);
    expect(res.body.spawned.recurrence).toMatchObject({ freq: 'weekly', mode: 'new_task' });
    // The answer carries the closed task, the new one and the new subtasks.
    expect(ids(res.body.tasks)).toEqual(expect.arrayContaining([task.id, res.body.spawned.id]));
    expect(res.body.tasks.filter((t: any) => t.parent_id === res.body.spawned.id)).toHaveLength(2);

    expect((await children(res.body.spawned.id)).map((t: any) => [t.title, t.status, t.due_date])).toEqual([['ZQ gather', 'not_started', '2026-03-08'], ['ZQ write', 'not_started', '2026-03-10']]);
    expect((await children(task.id)).map((t: any) => [t.status, t.due_date])).toEqual([['complete', '2026-03-01'], ['not_started', '2026-03-03']]);
    // Notes came along.
    expect((await w.ann('GET', `/tasks/${res.body.spawned.id}`)).body.notes).toBe('Agenda');
    const gather = (await children(res.body.spawned.id))[0];
    expect((await w.ann('GET', `/tasks/${gather.id}/notes`)).body.notes).toBe('Sources');
    // History says what happened.
    expect((await w.ann('GET', `/tasks/${task.id}/events`)).body.events.map((e: any) => e.type)).toEqual(['created', 'status', 'recurred']);
    expect((await w.ann('GET', `/tasks/${res.body.spawned.id}/events`)).body.events).toMatchObject([{ type: 'created', data: { repeats_from: task.id } }]);
  });

  it('reset mode: the same task comes back with the next date', async () => {
    const { w, task, children } = await setUp({ mode: 'reset' });
    const count = (await w.ann('GET', '/tasks?q=ZQ&include_closed=true')).body.total;
    const res = await w.ann('PATCH', `/tasks/${task.id}`, { status: 'complete', today: '2026-03-02' });
    expect(res.body).toMatchObject({ spawned: null, next_due: '2026-03-09', task: { id: task.id, status: 'not_started', due_date: '2026-03-09', occurrence: 2, completed_at: null } });
    expect((await children(task.id)).map((t: any) => [t.status, t.due_date])).toEqual([['not_started', '2026-03-08'], ['not_started', '2026-03-10']]);
    expect((await w.ann('GET', '/tasks?q=ZQ&include_closed=true')).body.total).toBe(count);
    expect(ids(res.body.tasks)).toHaveLength(3); // the task and both subtasks changed
  });

  it('a late completion rolls forward to the next date that is not in the past', async () => {
    for (const mode of ['reset', 'new_task']) {
      const { w, task, children } = await setUp({ mode });
      const res = await w.ann('PATCH', `/tasks/${task.id}`, { status: 'complete', today: '2026-03-24' });
      expect(res.body.next_due).toBe('2026-03-30');
      const next = mode === 'reset' ? task.id : res.body.spawned.id;
      expect((await children(next)).map((t: any) => t.due_date)).toEqual(['2026-03-29', '2026-03-31']);
    }
  });

  it('from completion: counts from the day it was closed; "today" is the workspace\'s today unless given', async () => {
    const { w, task } = await setUp({ mode: 'reset', anchor: 'completion', freq: 'daily', interval: 3 });
    expect((await w.ann('PATCH', `/tasks/${task.id}`, { status: 'complete', today: '2026-03-10' })).body.next_due).toBe('2026-03-13');
    // No `today` given: the test clock says 4 March in Chicago.
    expect((await w.ann('PATCH', `/tasks/${task.id}`, { status: 'skipped' })).body.next_due).toBe('2026-03-07');
    // `today` may also come in the query string.
    expect((await w.ann('PATCH', `/tasks/${task.id}?today=2026-05-01`, { status: 'complete' })).body.next_due).toBe('2026-05-04');
  });

  it('stops at ends_on', async () => {
    const { w, task } = await setUp({ mode: 'new_task', ends_on: '2026-03-10' });
    const once = await w.ann('PATCH', `/tasks/${task.id}`, { status: 'complete', today: '2026-03-02' });
    expect(once.body.next_due).toBe('2026-03-09');
    const last = await w.ann('PATCH', `/tasks/${once.body.spawned.id}`, { status: 'complete', today: '2026-03-09' });
    expect(last.body).toMatchObject({ spawned: null, next_due: null, task: { status: 'complete', recurrence: null } });
  });

  it('refuses a rule that makes no sense', async () => {
    const w = await world();
    for (const recurrence of [{ freq: 'hourly' }, { freq: 'daily', interval: 0 }, { freq: 'monthly', month_day: 40 }, { freq: 'weekly', ends_on: 'someday' }, 'weekly', 7]) {
      expectError(await w.ann('POST', '/tasks', { title: 'ZQ bad rule', recurrence }), 422, 'invalid');
    }
    expect((await w.ann('GET', '/tasks?q=ZQ%20bad%20rule')).body.total).toBe(0);
  });
});

// ---------------------------------------------------------------- finding tasks

describe('finding tasks', () => {
  /** A small shared project. Every query below is limited to it, so the starter content never gets in the way. */
  async function setUp() {
    const w = await world();
    const root = await w.task(w.ann, { title: 'ZQ root', sharing: WORKSPACE });
    const make = (title: string, extra: Record<string, unknown> = {}) => w.task(w.ann, { title, parent_id: root.id, ...extra });
    const alpha = await make('ZQ alpha', { due_date: '2026-03-04', assignee_id: '@me', notes: 'There is a NEEDLE in these notes' });
    const beta = await make('ZQ beta', { due_date: '2026-03-01', assignee_id: w.ben.id, status: 'in_progress' });
    const gamma = await make('ZQ gamma', { due_date: '2026-03-20', status: 'blocked' });
    const gammaChild = await w.task(w.ann, { title: 'ZQ gamma child', parent_id: gamma.id, due_date: '2026-03-06', assignee_id: 'ben@example.test' });
    const delta = await make('ZQ delta', { due_date: '2026-02-20', status: 'complete', assignee_id: '@me' });
    const epsilon = await make('ZQ epsilon', { assignee_id: 'Claude' });
    const under = `ancestor=${root.id}`;
    const find = async (who: Client, query: string) => {
      const res = await who('GET', `/tasks?${query}`);
      expect(res.status, `${query}: ${res.text}`).toBe(200);
      return titles(res.body.tasks).map((t) => t.replace('ZQ ', ''));
    };
    return { w, root, alpha, beta, gamma, gammaChild, delta, epsilon, under, find };
  }

  it('leaves closed tasks out unless asked, and lists in outline order', async () => {
    const { w, under, find } = await setUp();
    expect(await find(w.ann, under)).toEqual(['alpha', 'beta', 'gamma', 'gamma child', 'epsilon']);
    expect(await find(w.ann, `${under}&include_closed=true`)).toEqual(['alpha', 'beta', 'gamma', 'gamma child', 'delta', 'epsilon']);
    expect(await find(w.ann, `${under}&include_closed=false`)).toEqual(['alpha', 'beta', 'gamma', 'gamma child', 'epsilon']);
    const res = await w.ann('GET', `/tasks?${under}`);
    expect(res.body.total).toBe(5);
    expect(res.body.tasks[0]).toMatchObject({ depth: 1, effective_sharing: WORKSPACE, audience: expect.any(Array), path: [{ title: 'ZQ root' }] });
  });

  it('filters by status', async () => {
    const { w, under, find } = await setUp();
    expect(await find(w.ann, `${under}&status=open`)).toEqual(['alpha', 'beta', 'gamma', 'gamma child', 'epsilon']);
    expect(await find(w.ann, `${under}&status=closed`)).toEqual(['delta']);
    expect(await find(w.ann, `${under}&status=complete`)).toEqual(['delta']);
    expect(await find(w.ann, `${under}&status=blocked,in_progress`)).toEqual(['beta', 'gamma']);
    expect(await find(w.ann, `${under}&status=blocked,closed`)).toEqual(['gamma', 'delta']);
    expectError(await w.ann('GET', `/tasks?${under}&status=done`), 422, 'invalid');
  });

  it('filters by assignee: me, none, an id, a name or an email', async () => {
    const { w, under, find } = await setUp();
    expect(await find(w.ann, `${under}&assignee=me`)).toEqual(['alpha']);
    expect(await find(w.ann, `${under}&assignee=me&include_closed=true`)).toEqual(['alpha', 'delta']);
    expect(await find(w.ben, `${under}&assignee=me`)).toEqual(['beta', 'gamma child']);
    expect(await find(w.ann, `${under}&assignee=none`)).toEqual(['gamma']);
    expect(await find(w.ann, `${under}&assignee=${w.ben.id}`)).toEqual(['beta', 'gamma child']);
    expect(await find(w.ann, `${under}&assignee=ben@example.test`)).toEqual(['beta', 'gamma child']);
    expect(await find(w.ann, `${under}&assignee=claude`)).toEqual(['epsilon']);
    expectError(await w.ann('GET', `/tasks?${under}&assignee=stranger@example.test`), 422, 'invalid');
  });

  it('filters by parent, by ancestor, and finds the top of the caller\'s own tree', async () => {
    const { w, root, alpha, gamma, gammaChild, epsilon, find } = await setUp();
    expect(await find(w.ann, `parent=${root.id}`)).toEqual(['alpha', 'beta', 'gamma', 'epsilon']);
    expect(await find(w.ann, `parent=${gamma.id}`)).toEqual(['gamma child']);
    expect(await find(w.ann, `ancestor=${gamma.id}`)).toEqual(['gamma child']);
    expect(await find(w.ann, `parent=${alpha.id}`)).toEqual([]);
    const top = ids((await w.ann('GET', '/tasks?parent=none')).body.tasks);
    expect(top).toContain(root.id);
    expect(top).not.toContain(alpha.id);
    expect(top).not.toContain(gammaChild.id);
    // Claude sees one task of this project. Its parent is hidden, so for Claude it is a top-level task.
    expect(await find(w.claude, `ancestor=${root.id}`)).toEqual(['epsilon']);
    expect(ids((await w.claude('GET', '/tasks?parent=none')).body.tasks)).toContain(epsilon.id);
  });

  it('filters by due date presets, with "today" where the workspace is or as given', async () => {
    const { w, under, find } = await setUp();
    expect(await find(w.ann, `${under}&due=today`)).toEqual(['alpha']);
    expect(await find(w.ann, `${under}&due=overdue`)).toEqual(['beta']); // delta is late too, but done
    expect(await find(w.ann, `${under}&due=overdue&include_closed=true`)).toEqual(['beta']);
    expect(await find(w.ann, `${under}&due=this_week`)).toEqual(['alpha', 'beta', 'gamma child']);
    expect(await find(w.ann, `${under}&due=next_30_days`)).toEqual(['alpha', 'gamma', 'gamma child']);
    expect(await find(w.ann, `${under}&due=today&today=2026-03-20`)).toEqual(['gamma']);
    expect(await find(w.ann, `${under}&due=overdue&today=2026-03-21`)).toEqual(['alpha', 'beta', 'gamma', 'gamma child']);
    expectError(await w.ann('GET', `/tasks?${under}&due=someday`), 422, 'invalid');
  });

  it('searches titles and the start of the notes, whatever the capitals', async () => {
    const { w, under, find } = await setUp();
    expect(await find(w.ann, `${under}&q=GAMMA`)).toEqual(['gamma', 'gamma child']);
    expect(await find(w.ann, `${under}&q=needle`)).toEqual(['alpha']);
    expect(await find(w.ann, `${under}&q=delta`)).toEqual([]); // closed
    expect(await find(w.ann, `${under}&q=delta&include_closed=true`)).toEqual(['delta']);
    expect(await find(w.ann, `${under}&q=nothing-like-this`)).toEqual([]);
  });

  it('sorts, and pages with a total', async () => {
    const { w, under, find } = await setUp();
    expect(await find(w.ann, `${under}&sort=due_date:asc`)).toEqual(['beta', 'alpha', 'gamma child', 'gamma', 'epsilon']);
    expect(await find(w.ann, `${under}&sort=due_date:desc`)).toEqual(['gamma', 'gamma child', 'alpha', 'beta', 'epsilon']); // no date still last
    expect(await find(w.ann, `${under}&sort=title:desc`)).toEqual(['gamma child', 'gamma', 'epsilon', 'beta', 'alpha']);
    expect(await find(w.ann, `${under}&sort=status:asc,title:desc`)).toEqual(['gamma child', 'epsilon', 'alpha', 'beta', 'gamma']);
    expect(await find(w.ann, `${under}&sort=title`)).toEqual(['alpha', 'beta', 'epsilon', 'gamma', 'gamma child']);

    const page = await w.ann('GET', `/tasks?${under}&sort=due_date:asc&limit=2&offset=1`);
    expect(titles(page.body.tasks)).toEqual(['ZQ alpha', 'ZQ gamma child']);
    expect(page.body.total).toBe(5);
    expect((await w.ann('GET', `/tasks?${under}&limit=2&offset=40`)).body).toEqual({ tasks: [], total: 5 });
    expect((await w.ann('GET', `/tasks?${under}&limit=0&offset=-3`)).body.tasks).toHaveLength(5); // nonsense falls back to the defaults

    for (const sort of ['priority:asc', 'title:sideways', 'prop:p_nosuchprop22:asc', ':asc']) {
      expectError(await w.ann('GET', `/tasks?${under}&sort=${sort}`), 422, 'invalid');
    }
  });

  it('sorts by a property, whose field name has a colon of its own', async () => {
    const { w, alpha, beta, gamma, under, find } = await setUp();
    const size = await w.property(w.ann, { name: 'ZQ Size', type: 'number' });
    for (const [t, n] of [[alpha, 3], [beta, 20], [gamma, 7]] as const) await w.ann('PATCH', `/tasks/${t.id}`, { props: { 'ZQ Size': n } });
    // gamma child inherits 7 from gamma; epsilon has no value and comes last either way.
    expect(await find(w.ann, `${under}&sort=prop:${size.id}:desc,title:asc`)).toEqual(['beta', 'gamma', 'gamma child', 'alpha', 'epsilon']);
    expect(await find(w.ann, `${under}&sort=prop:${size.id},title`)).toEqual(['alpha', 'gamma', 'gamma child', 'beta', 'epsilon']);
  });

  it('takes a filter as JSON, with groups inside groups', async () => {
    const { w, root, under, find } = await setUp();
    const inRoot = { field: 'ancestor', op: 'is', value: root.id } as const;
    expect(await find(w.ann, `filter=${asQuery(and(inRoot, { field: 'assignee', op: 'is', value: '@me' }))}`)).toEqual(['alpha']);
    expect(await find(w.ben, `filter=${asQuery(and(inRoot, { field: 'assignee', op: 'is', value: '@me' }))}`)).toEqual(['beta', 'gamma child']);
    // A filter that names a status decides for itself whether closed tasks show.
    expect(await find(w.ann, `filter=${asQuery(and(inRoot, or({ field: 'status', op: 'is', value: 'blocked' }, { field: 'assignee', op: 'is', value: '@me' })))}`)).toEqual(['alpha', 'gamma', 'delta']);
    expect(await find(w.ann, `filter=${asQuery(and(inRoot, { field: 'status', op: 'is', value: '@closed' }))}`)).toEqual(['delta']);
    // Combined with the short parameters, everything must hold.
    expect(await find(w.ann, `${under}&assignee=${w.ben.id}&filter=${asQuery(and({ field: 'due_date', op: 'after', value: '@today' }))}`)).toEqual(['gamma child']);
    expect(await find(w.ann, `${under}&filter=${asQuery(and({ field: 'due_date', op: 'on_or_before', value: { offset_days: 2 } }, { field: 'has_children', op: 'is_false' }))}`)).toEqual(['alpha', 'beta', 'gamma child']);

    const bad = async (filter: unknown) => w.ann('GET', `/tasks?filter=${encodeURIComponent(typeof filter === 'string' ? filter : JSON.stringify(filter))}`);
    expectError(await bad('{ not json'), 400, 'bad_request');
    for (const filter of [
      [], 'just text', { conditions: [] }, { combinator: 'xor', conditions: [] }, { combinator: 'and', conditions: 'none' }, and(null as never), and('status' as never),
      and({ field: 'priority', op: 'is', value: 1 } as never), and({ field: 'title', op: 'resembles', value: 'x' } as never), and({ field: 'prop:p_nosuchprop22', op: 'is', value: 1 }),
      and({ field: 'due_date', op: 'within', value: 'fortnight' }), and({ op: 'is', value: 1 } as never),
    ]) {
      const res = await bad(JSON.stringify(filter));
      expect(res.status, JSON.stringify(filter)).toBe(422);
    }
  });

  it('POST /tasks/query takes the same things in a body', async () => {
    const { w, root } = await setUp();
    const inRoot = { field: 'ancestor', op: 'is', value: root.id };
    const res = await w.ann('POST', '/tasks/query', { filter: and(inRoot as never, { field: 'status', op: 'in', value: ['blocked', 'in_progress', 'complete'] }), sort: [{ field: 'title', dir: 'desc' }], limit: 2, q: 'zq' });
    expect(res.status).toBe(200);
    expect(titles(res.body.tasks)).toEqual(['ZQ gamma', 'ZQ delta']);
    expect(res.body.total).toBe(3);
    expect(titles((await w.ann('POST', '/tasks/query', { filter: and(inRoot as never), include_closed: true, sort: 'due_date:asc', offset: 4 })).body.tasks)).toEqual(['ZQ gamma', 'ZQ epsilon']);
    expect(titles((await w.ann('POST', '/tasks/query', { filter: and(inRoot as never, { field: 'due_date', op: 'is', value: '@today' }), today: '2026-03-06' })).body.tasks)).toEqual(['ZQ gamma child']);
    expectError(await w.ann('POST', '/tasks/query', { filter: 'status is open' }), 400, 'bad_request');
    expectError(await w.ann('POST', '/tasks/query', { filter: { combinator: 'and' } }), 422, 'invalid');
    expectError(await w.ann('POST', '/tasks/query', { filter: 42 }), 422, 'invalid');
    expectError(await w.ann('POST', '/tasks/query', { sort: 42 }), 422, 'invalid');
    expectError(await w.anon('POST', '/tasks/query', {}), 401, 'unauthenticated');
  });

  it('applies a view\'s filter, closed setting and sort, which the request may then narrow or re-sort', async () => {
    const { w, root, under } = await setUp();
    const view = (await w.ann('POST', '/views', {
      name: "Ben's by date",
      config: { filter: and({ field: 'ancestor', op: 'is', value: root.id }, { field: 'assignee', op: 'is', value: w.ben.id }), sort: [{ field: 'due_date', dir: 'desc' }], show_closed: false },
    })).body.view;
    const everything = (await w.ann('POST', '/views', { name: 'With closed', config: { filter: and({ field: 'ancestor', op: 'is', value: root.id }), show_closed: true, sort: [{ field: 'title', dir: 'asc' }] } })).body.view;

    expect(titles((await w.ann('GET', `/tasks?view=${view.id}`)).body.tasks)).toEqual(['ZQ gamma child', 'ZQ beta']);
    expect(titles((await w.ann('GET', `/tasks?view=${view.id}&sort=title:asc`)).body.tasks)).toEqual(['ZQ beta', 'ZQ gamma child']);
    expect(titles((await w.ann('GET', `/tasks?view=${view.id}&due=overdue`)).body.tasks)).toEqual(['ZQ beta']);
    expect(titles((await w.ann('POST', '/tasks/query', { view_id: view.id, q: 'child' })).body.tasks)).toEqual(['ZQ gamma child']);
    expect(titles((await w.ann('GET', `/tasks?view=${everything.id}`)).body.tasks)).toEqual(['ZQ alpha', 'ZQ beta', 'ZQ delta', 'ZQ epsilon', 'ZQ gamma', 'ZQ gamma child']);
    expect((await w.ann('GET', `/tasks?${under}&view=${everything.id}&status=open`)).body.total).toBe(5);

    expectError(await w.ann('GET', '/tasks?view=v_nosuchview222'), 404, 'not_found');
    expectError(await w.ben('GET', `/tasks?view=${view.id}`), 404, 'not_found'); // Ann's private view
  });
});

// ---------------------------------------------------------------- views

describe('views', () => {
  async function setUp() {
    const w = await world();
    const root = await w.task(w.ann, { title: 'ZQ root', sharing: WORKSPACE });
    const make = (who: Client, title: string, extra: Record<string, unknown> = {}) => w.task(who, { title, parent_id: root.id, ...extra });
    const a = await make(w.ann, 'ZQ a', { assignee_id: w.ann.id, due_date: '2026-03-05' });
    const b = await make(w.ann, 'ZQ b', { assignee_id: w.ben.id, due_date: '2026-03-06', status: 'blocked' });
    const c = await make(w.ann, 'ZQ c', { assignee_id: w.ben.id, due_date: '2026-04-20' });
    const d = await make(w.ann, 'ZQ d', { assignee_id: w.ben.id, status: 'complete' });
    const bensOwn = await w.task(w.ben, { title: 'ZQ private to Ben', assignee_id: w.ben.id, due_date: '2026-03-05' });
    const zq = { field: 'title', op: 'contains', value: 'ZQ ' } as const;
    const read = async (who: Client, viewId: string) => {
      const res = await who('GET', `/views/${viewId}/tasks`);
      expect(res.status, res.text).toBe(200);
      return res.body;
    };
    return { w, root, a, b, c, d, bensOwn, zq, read };
  }

  it('creates, changes and deletes a view, for its owner only', async () => {
    const { w, zq } = await setUp();
    const made = await w.ann('POST', '/views', { name: '  ZQ view ', icon: '📌', config: { filter: and(zq), layout: 'board', group_by: 'status' } });
    expect(made.status).toBe(200);
    const view = made.body.view;
    expect(view).toMatchObject({ id: expect.stringMatching(/^v_/), name: 'ZQ view', icon: '📌', owner_id: w.ann.id, parent_id: null, shared_with: 'none' });
    expect(view.config).toMatchObject({ layout: 'board', group_by: 'status', hierarchy: 'tree', show_closed: false, inherit_parent_filter: true, filter: and(zq) });
    expect(ids((await w.ann('GET', '/views')).body.views)).toContain(view.id);
    expect(ids((await w.ann('GET', '/bootstrap')).body.views)).toContain(view.id);
    expect(ids((await w.ben('GET', '/views')).body.views)).not.toContain(view.id);

    const changed = await w.ann('PATCH', `/views/${view.id}`, { name: 'Renamed', config: { show_closed: true }, shared_with: 'workspace' });
    expect(changed.body.view).toMatchObject({ name: 'Renamed', shared_with: 'workspace', config: { show_closed: true, layout: 'board', filter: and(zq) } });

    // Shared now: Ben can read it and copy it, but it is not his to change.
    expect(ids((await w.ben('GET', '/views')).body.views)).toContain(view.id);
    expectError(await w.ben('PATCH', `/views/${view.id}`, { name: 'Mine now' }), 403, 'forbidden');
    expectError(await w.ben('DELETE', `/views/${view.id}`), 403, 'forbidden');
    const copy = (await w.ben('POST', `/views/${view.id}/duplicate`)).body.view;
    expect(copy).toMatchObject({ owner_id: w.ben.id, name: 'Renamed', shared_with: 'none' });
    expect(copy.id).not.toBe(view.id);
    // The agent is not reached by sharing with the workspace.
    expect(ids((await w.claude('GET', '/views')).body.views)).not.toContain(view.id);
    expectError(await w.claude('GET', `/views/${view.id}/tasks`), 404, 'not_found');

    expect((await w.ann('DELETE', `/views/${view.id}`)).body).toEqual({ removed: [view.id] });
    expectError(await w.ann('GET', `/views/${view.id}/tasks`), 404, 'not_found');
    expect(ids((await w.ben('GET', '/views')).body.views)).toContain(copy.id);
  });

  it('refuses settings that would break the view for everyone reading it', async () => {
    const { w } = await setUp();
    for (const config of [
      { filter: 'open tasks' }, { filter: { combinator: 'and', conditions: [null] } }, { filter: { combinator: 'and', conditions: [{ field: 42, op: 'is' }] } },
      { filter: and({ field: 'title', op: 'smells_like', value: 'x' } as never) }, { sort: 'due_date' }, { sort: [{ field: 'due_date' }] }, { sort: [{ field: 7, dir: 'asc' }] },
      { visible_fields: 'assignee' }, { visible_fields: [1, 2] }, { group_by: 42 }, 'list',
    ]) {
      const res = await w.ann('POST', '/views', { name: 'ZQ broken', config });
      expect(res.status, JSON.stringify(config)).toBe(422);
    }
    expectError(await w.ann('POST', '/views', { name: '' }), 422, 'invalid');
    expectError(await w.ann('POST', '/views', { name: 'ZQ x', shared_with: 'everyone' }), 422, 'invalid');
    expectError(await w.ann('POST', '/views', { name: 'ZQ x', shared_with: ['stranger@example.test'] }), 422, 'invalid');
    expect((await w.ann('GET', '/views')).body.views.filter((v: any) => v.name.startsWith('ZQ'))).toEqual([]);
    // A condition on a property that has since been deleted is allowed to stay in a saved view: it is ignored.
    const stale = await w.ann('POST', '/views', { name: 'ZQ stale', config: { filter: and({ field: 'prop:p_deletedprop22', op: 'is', value: 'x' }) } });
    expect(stale.status).toBe(200);
    expect((await w.ann('GET', `/views/${stale.body.view.id}/tasks`)).status).toBe(200);
  });

  it('a nested view narrows its parent', async () => {
    const { w, zq, read } = await setUp();
    const open = (await w.ann('POST', '/views', { name: 'ZQ open', config: { filter: and(zq), hierarchy: 'flat' } })).body.view;
    const bens = (await w.ann('POST', '/views', { name: "Ben's", parent_id: open.id, config: { filter: and({ field: 'assignee', op: 'is', value: w.ben.id }), hierarchy: 'flat' } })).body.view;
    const soon = (await w.ann('POST', '/views', { name: 'Soon', parent_id: bens.id, config: { filter: and({ field: 'due_date', op: 'within', value: 'next_7_days' }), hierarchy: 'flat' } })).body.view;
    const loose = (await w.ann('POST', '/views', { name: 'Loose', parent_id: bens.id, config: { inherit_parent_filter: false, filter: and(zq, { field: 'due_date', op: 'within', value: 'next_7_days' }), hierarchy: 'flat' } })).body.view;
    expect(soon.parent_id).toBe(bens.id);

    expect(titles((await read(w.ann, open.id)).tasks)).toEqual(['ZQ root', 'ZQ a', 'ZQ b', 'ZQ c']);
    expect(titles((await read(w.ann, bens.id)).tasks)).toEqual(['ZQ b', 'ZQ c']);
    expect(titles((await read(w.ann, soon.id)).tasks)).toEqual(['ZQ b']);
    expect(titles((await read(w.ann, loose.id)).tasks)).toEqual(['ZQ a', 'ZQ b']); // only its own filter
    // The task list endpoint agrees with the view endpoint.
    expect(titles((await w.ann('GET', `/tasks?view=${soon.id}`)).body.tasks)).toEqual(['ZQ b']);

    // Widen the grandparent and the views beneath it follow.
    await w.ann('PATCH', `/views/${open.id}`, { config: { show_closed: true } });
    await w.ann('PATCH', `/views/${bens.id}`, { config: { show_closed: true } });
    expect(titles((await read(w.ann, bens.id)).tasks)).toEqual(['ZQ b', 'ZQ c', 'ZQ d']);

    // Deleting a view takes the views inside it along.
    const gone = (await w.ann('DELETE', `/views/${bens.id}`)).body.removed;
    expect(gone.sort()).toEqual([bens.id, soon.id, loose.id].sort());
  });

  it('nests four levels and no deeper, and never under someone else\'s view', async () => {
    const { w } = await setUp();
    const chain = [(await w.ann('POST', '/views', { name: 'ZQ v0', shared_with: 'workspace' })).body.view];
    for (let depth = 1; depth <= 4; depth++) chain.push((await w.ann('POST', '/views', { name: `ZQ v${depth}`, parent_id: chain[depth - 1].id })).body.view);
    expectError(await w.ann('POST', '/views', { name: 'ZQ v5', parent_id: chain[4].id }), 422, 'invalid');
    expectError(await w.ann('PATCH', `/views/${chain[0].id}`, { parent_id: chain[2].id }), 422, 'invalid');
    expectError(await w.ben('POST', '/views', { name: 'ZQ squatter', parent_id: chain[0].id }), 403, 'forbidden'); // shared with Ben, but not his
    expectError(await w.ben('POST', '/views', { name: 'ZQ squatter', parent_id: chain[1].id }), 404, 'not_found'); // not shared with Ben at all
  });

  it('a shared view is a shared lens: each reader sees their own tasks through it', async () => {
    const { w, a, b, c, bensOwn, zq, read } = await setUp();
    // "Mine" sits under a view that is NOT shared; the reader still gets the parent's filter.
    const parent = (await w.ann('POST', '/views', { name: 'ZQ everything', config: { filter: and(zq) } })).body.view;
    const mine = (await w.ann('POST', '/views', { name: 'Mine', parent_id: parent.id, shared_with: 'workspace', config: { filter: and({ field: 'assignee', op: 'is', value: '@me' }), hierarchy: 'flat', sort: [{ field: 'due_date', dir: 'asc' }] } })).body.view;

    expect(ids((await read(w.ann, mine.id)).tasks)).toEqual([a.id]);
    const forBen = await read(w.ben, mine.id);
    // Ben's reading includes a task that is private to him. Ann's never does.
    expect(ids(forBen.tasks)).toEqual([bensOwn.id, b.id, c.id]);
    expect((await w.ann('GET', `/views/${mine.id}/tasks`)).text).not.toContain(bensOwn.id);
    expect(w.ann.log.join('\n')).not.toContain('ZQ private to Ben');

    // What Ben is given: the view without its hidden parent, carrying that parent's filter.
    expect(forBen.view).toMatchObject({ id: mine.id, parent_id: null, owner_id: w.ann.id, base_filter: and(zq) });
    const listed = (await w.ben('GET', '/views')).body.views;
    expect(ids(listed)).toContain(mine.id);
    expect(ids(listed)).not.toContain(parent.id);
    expectError(await w.ben('GET', `/views/${parent.id}/tasks`), 404, 'not_found');
    expect(w.ben.log.join('\n')).not.toContain('ZQ everything');

    // Shared with one person by name: only they get it.
    const forCat = (await w.ann('POST', '/views', { name: 'ZQ for Cat', shared_with: ['cat@example.test'] })).body.view;
    expect(forCat.shared_with).toEqual([w.cat.id]);
    expect(ids((await w.cat('GET', '/views')).body.views)).toContain(forCat.id);
    expect(ids((await w.ben('GET', '/views')).body.views)).not.toContain(forCat.id);
  });

  it('in tree mode, gives the ancestors of matches as context rows', async () => {
    const { w, root, b, zq, read } = await setUp();
    const deep = await w.task(w.ann, { title: 'ZQ deep', parent_id: b.id, status: 'blocked' });
    const filter = and(zq, { field: 'status', op: 'is', value: 'blocked' });
    const tree = (await w.ann('POST', '/views', { name: 'Tree', config: { filter, hierarchy: 'tree' } })).body.view;
    const flat = (await w.ann('POST', '/views', { name: 'Flat', config: { filter, hierarchy: 'flat' } })).body.view;

    const asTree = await read(w.ann, tree.id);
    expect(titles(asTree.tasks)).toEqual(['ZQ b', 'ZQ deep']);
    expect(ids(asTree.context)).toEqual([root.id]); // b is a match, so it is not repeated as context
    expect(asTree.context[0]).toMatchObject({ title: 'ZQ root', child_count: 4 });
    const asFlat = await read(w.ann, flat.id);
    expect(titles(asFlat.tasks)).toEqual(['ZQ b', 'ZQ deep']);
    expect(asFlat.context).toEqual([]);
    expect(deep.depth).toBe(2);
  });
});

// ---------------------------------------------------------------- tasks: the everyday calls

describe('tasks', () => {
  it('creates a task and answers with everything that changed', async () => {
    const w = await world();
    const parent = await w.task(w.ann, { title: 'Parent' });
    const res = await w.ann('POST', '/tasks', { title: '  Write   the brief ', parent_id: parent.id, due_date: '2026-03-10', due_time: '09:30', assignee_id: 'ben@example.test', notes: '# Brief\n\nDetails here.' });
    expect(res.status).toBe(201);
    expect(res.body.task).toMatchObject({
      id: expect.stringMatching(/^t_/), title: 'Write the brief', parent_id: parent.id, status: 'not_started', due_date: '2026-03-10', due_time: '09:30',
      assignee_id: w.ben.id, owner_id: w.ann.id, notes_excerpt: 'Brief Details here.', depth: 1, path: [{ id: parent.id, title: 'Parent' }], child_count: 0,
    });
    expect(res.body.task.audience.sort()).toEqual([w.ann.id, w.ben.id].sort());
    // The parent is in the answer too, because its subtask count changed.
    expect(res.body.tasks.find((t: any) => t.id === parent.id)).toMatchObject({ child_count: 1, open_child_count: 1 });
    expect(res.body.removed).toEqual([]);

    for (const bad of [{}, { title: '' }, { title: 42 }, { title: 'x', notes: 42 }, { title: 'x', status: 'done' }, { title: 'x', due_date: '2026-02-30' }, { title: 'x', due_date: '2026-03-10', due_time: '25:00' }, { title: 'x', children: 'none' }, { title: 'x', children: ['a'] }, { title: 'x', sharing: 'everyone' }]) {
      const refused = await w.ann('POST', '/tasks', bad);
      expect(refused.status, JSON.stringify(bad)).toBe(422);
    }
    expectError(await w.ann('POST', '/tasks', { title: 'x', assignee_id: 'stranger@example.test' }), 422, 'invalid');
  });

  it('keeps a client-chosen id, so the app can show a task before the server answers', async () => {
    const w = await world();
    const res = await w.ann('POST', '/tasks', { id: 't_pqrstuv23456', title: 'Optimistic' });
    expect(res.body.task.id).toBe('t_pqrstuv23456');
    expect((await w.ann('POST', '/tasks', { id: 't_pqrstuv23456', title: 'Second with that id' })).body.task.id).not.toBe('t_pqrstuv23456');
    expect((await w.ann('POST', '/tasks', { id: '../../global', title: 'Odd id' })).body.task.id).toMatch(/^t_[a-z0-9]{12}$/);
  });

  it('reads one task with its notes, direct subtasks and ancestors', async () => {
    const w = await world();
    const top = await w.task(w.ann, { title: 'Top', children: [{ title: 'Mid', notes: 'Mid notes, *formatted*', children: [{ title: 'Low B' }, { title: 'Low A', status: 'complete' }] }] });
    const mid = (await w.ann('GET', `/tasks?parent=${top.id}`)).body.tasks[0];
    const detail = (await w.ann('GET', `/tasks/${mid.id}`)).body;
    expect(detail.task).toMatchObject({ title: 'Mid', depth: 1, child_count: 2, open_child_count: 1, notes_length: 22 });
    expect(detail.notes).toBe('Mid notes, *formatted*');
    expect(titles(detail.children)).toEqual(['Low B', 'Low A']); // in their own order, closed ones included
    expect(titles(detail.ancestors)).toEqual(['Top']);
    expect((await w.ann('GET', `/tasks/${mid.id}/notes`)).body).toEqual({ notes: 'Mid notes, *formatted*' });
    expect((await w.ann('GET', `/tasks/${top.id}/notes`)).body).toEqual({ notes: '' });
  });

  it('updates fields, replaces notes, and records the history', async () => {
    const w = await world();
    const t = await w.task(w.ann, { title: 'Before', sharing: WORKSPACE, notes: 'First notes' });
    const res = await w.ben('PATCH', `/tasks/${t.id}`, { title: 'After', due_date: '2026-03-12', due_time: '14:00', status: 'in_progress', assignee_id: '@me', notes: 'Second notes' });
    expect(res.body.task).toMatchObject({ title: 'After', due_date: '2026-03-12', due_time: '14:00', status: 'in_progress', assignee_id: w.ben.id, notes_excerpt: 'Second notes' });
    expect(res.body).toMatchObject({ spawned: null, next_due: null, removed: [] });
    expect((await w.ann('GET', `/tasks/${t.id}`)).body.notes).toBe('Second notes');

    await w.ann('PATCH', `/tasks/${t.id}`, { notes: null }); // null clears, like an empty string
    expect((await w.ann('GET', `/tasks/${t.id}`)).body).toMatchObject({ notes: '', task: { notes_excerpt: '', notes_length: 0 } });
    await w.ann('PATCH', `/tasks/${t.id}`, { status: 'complete' });

    const events = (await w.ann('GET', `/tasks/${t.id}/events`)).body.events;
    expect(events.map((e: any) => [e.type, e.actor_id === w.ann.id ? 'ann' : 'ben'])).toEqual([
      ['created', 'ann'], ['renamed', 'ben'], ['due', 'ben'], ['assigned', 'ben'], ['status', 'ben'], ['status', 'ann'],
    ]);
    expect(events[1]).toMatchObject({ id: expect.stringMatching(/^ev_/), task_id: t.id, body: '', data: { from: 'Before', to: 'After' } });
    expect(events.map((e: any) => e.created_at)).toEqual([...events.map((e: any) => e.created_at)].sort()); // oldest first

    // An empty change is fine and changes nothing.
    const same = await w.ann('PATCH', `/tasks/${t.id}`, {});
    expect(same.body).toMatchObject({ task: { title: 'After' }, tasks: [], removed: [] });
    for (const bad of [{ title: '' }, { title: 7 }, { status: 'done' }, { due_date: 'soon' }, { notes: 42 }, { assignee_id: 'stranger@example.test' }, { sharing: { mode: 'public' } }]) {
      expect((await w.ann('PATCH', `/tasks/${t.id}`, bad)).status, JSON.stringify(bad)).toBe(422);
    }
    expect(await w.get(w.ann, t.id)).toMatchObject({ title: 'After', status: 'complete' });
  });

  it('adds comments to the history, counts them, and returns the new one', async () => {
    const w = await world();
    const t = await w.task(w.ann, { title: 'Discuss', sharing: WORKSPACE });
    const first = await w.ben('POST', `/tasks/${t.id}/comments`, { body: '  Looks **good** to me.  ' });
    expect(first.status).toBe(201);
    expect(first.body.event).toMatchObject({ id: expect.stringMatching(/^ev_/), task_id: t.id, actor_id: w.ben.id, type: 'comment', body: 'Looks **good** to me.', data: {} });
    expect(first.body.task).toMatchObject({ id: t.id, comment_count: 1 });
    await w.claude('POST', '/tasks', { title: 'unrelated' });
    const second = await w.ann('POST', `/tasks/${t.id}/comments`, { body: 'Thanks.' });
    expect(second.body.task.comment_count).toBe(2);

    const events = (await w.cat('GET', `/tasks/${t.id}/events`)).body.events;
    expect(events.filter((e: any) => e.type === 'comment').map((e: any) => [e.actor_id, e.body])).toEqual([[w.ben.id, 'Looks **good** to me.'], [w.ann.id, 'Thanks.']]);
    expect(events.find((e: any) => e.id === first.body.event.id)).toEqual(first.body.event);

    for (const body of ['', '   ', 42, null, 'x'.repeat(20_001)]) expectError(await w.ben('POST', `/tasks/${t.id}/comments`, { body }), 422, 'invalid');
    expectError(await w.ben('POST', `/tasks/${t.id}/comments`, {}), 422, 'invalid');
    expect((await w.get(w.ann, t.id)).comment_count).toBe(2);
  });

  it('moves and reorders', async () => {
    const w = await world();
    const parent = await w.task(w.ann, { title: 'Parent', children: [{ title: 'One' }, { title: 'Two' }, { title: 'Three' }] });
    const order = async () => titles((await w.ann('GET', `/tasks/${parent.id}`)).body.children);
    const [one, two, three] = (await w.ann('GET', `/tasks/${parent.id}`)).body.children;

    await w.ann('POST', `/tasks/${three.id}/move`, { first: true });
    expect(await order()).toEqual(['Three', 'One', 'Two']);
    await w.ann('POST', `/tasks/${three.id}/move`, { after_id: one.id });
    expect(await order()).toEqual(['One', 'Three', 'Two']);
    await w.ann('POST', `/tasks/${two.id}/move`, { before_id: one.id });
    expect(await order()).toEqual(['Two', 'One', 'Three']);

    const out = await w.ann('POST', `/tasks/${one.id}/move`, { parent_id: null });
    expect(out.body.task).toMatchObject({ parent_id: null, depth: 0 });
    expect(await order()).toEqual(['Two', 'Three']);
    const under = await w.ann('POST', `/tasks/${one.id}/move`, { parent_id: two.id });
    expect(under.body.task).toMatchObject({ parent_id: two.id, depth: 2 });
    expect((await w.ann('GET', `/tasks/${one.id}/events`)).body.events.filter((e: any) => e.type === 'moved').map((e: any) => e.data)).toEqual([{ from: parent.id, to: null }, { from: null, to: two.id }]);
    expectError(await w.ann('POST', `/tasks/${one.id}/move`, { parent_id: 't_nosuchtask2222' }), 404, 'not_found');
  });

  it('duplicates a task with its subtasks and notes', async () => {
    const w = await world();
    const original = await w.task(w.ann, { title: 'Launch', notes: 'Launch notes', status: 'complete', sharing: WORKSPACE, children: [{ title: 'Step', notes: 'Step notes', status: 'complete' }] });
    const res = await w.ben('POST', `/tasks/${original.id}/duplicate`, {});
    expect(res.status).toBe(201);
    expect(res.body.task).toMatchObject({ title: 'Launch (copy)', owner_id: w.ben.id, status: 'not_started', child_count: 1, parent_id: null });
    const copyDetail = (await w.ben('GET', `/tasks/${res.body.task.id}`)).body;
    expect(copyDetail.notes).toBe('Launch notes');
    expect(copyDetail.children).toMatchObject([{ title: 'Step', status: 'not_started', owner_id: w.ben.id }]);
    expect((await w.ben('GET', `/tasks/${copyDetail.children[0].id}/notes`)).body.notes).toBe('Step notes');

    const alone = await w.ann('POST', `/tasks/${original.id}/duplicate`, { include_subtasks: false, reset_status: false, title: 'Just the top' });
    expect(alone.body.task).toMatchObject({ title: 'Just the top', status: 'complete', child_count: 0 });
    expectError(await w.ann('POST', `/tasks/${original.id}/duplicate`, { title: 99 }), 422, 'invalid');
  });

  it('trashes, restores and purges, cleaning up notes and history when a task is gone for good', async () => {
    const w = await world();
    const store = w.store as MemoryStore;
    const keep = await w.task(w.ann, { title: 'Keep me', notes: 'Kept notes' });
    const parent = await w.task(w.ann, { title: 'Doomed', notes: 'Doomed notes', children: [{ title: 'Doomed child', notes: 'Child notes' }] });
    const child = (await w.ann('GET', `/tasks?parent=${parent.id}`)).body.tasks[0];
    const keysFor = (id: string) => store.keys().filter((k) => k.endsWith(`/${id}`));
    expect(keysFor(parent.id)).toEqual([KEY.events(w.workspaceId, parent.id), KEY.notes(w.workspaceId, parent.id)]);
    expect(keysFor(child.id)).toHaveLength(2);

    const trashed = await w.ann('DELETE', `/tasks/${parent.id}`);
    expect(trashed.body.removed.sort()).toEqual([parent.id, child.id].sort());
    expect(await w.get(w.ann, parent.id)).toBeNull();
    expect((await w.ann('GET', '/trash')).body.tasks).toMatchObject([{ id: parent.id, title: 'Doomed', deleted_at: expect.any(String) }]); // the top of the group only
    expectError(await w.ann('DELETE', `/tasks/${parent.id}`), 404, 'not_found');

    const restored = await w.ann('POST', `/tasks/${parent.id}/restore`);
    expect(restored.body.task).toMatchObject({ id: parent.id, deleted_at: null, child_count: 1 });
    expect(ids(restored.body.tasks).sort()).toEqual([parent.id, child.id].sort());
    expect((await w.ann('GET', `/tasks/${child.id}`)).body.notes).toBe('Child notes');
    expect((await w.ann('GET', '/trash')).body.tasks).toEqual([]);
    expectError(await w.ann('DELETE', `/tasks/${parent.id}/purge`), 404, 'not_found'); // only from the trash

    await w.ann('DELETE', `/tasks/${parent.id}`);
    const purged = await w.ann('DELETE', `/tasks/${parent.id}/purge`);
    expect(purged.body.removed.sort()).toEqual([parent.id, child.id].sort());
    expect(keysFor(parent.id)).toEqual([]);
    expect(keysFor(child.id)).toEqual([]);
    expect(keysFor(keep.id)).toHaveLength(2);
    expect((await w.ann('GET', '/trash')).body.tasks).toEqual([]);
    expectError(await w.ann('POST', `/tasks/${parent.id}/restore`), 404, 'not_found');
    const data = (await store.get<any>(KEY.data(w.workspaceId)))!.value;
    expect(data.tasks.some((t: any) => t.id === parent.id || t.id === child.id)).toBe(false);
  });

  it('makes a Google Calendar link, the same one the app makes', async () => {
    const w = await world();
    const allDay = await w.task(w.ann, { title: 'Pay the invoice & file it', due_date: '2026-03-10', notes: 'Invoice #42 is in the shared drive.' });
    const timed = await w.task(w.ann, { title: 'Call at a quarter to midnight', due_date: '2026-03-10', due_time: '23:45' });
    const undated = await w.task(w.ann, { title: 'Someday' });

    const link = new URL((await w.ann('GET', `/tasks/${allDay.id}/calendar`)).body.url);
    expect(`${link.origin}${link.pathname}`).toBe('https://calendar.google.com/calendar/render');
    expect(link.searchParams.get('action')).toBe('TEMPLATE');
    expect(link.searchParams.get('text')).toBe('Pay the invoice & file it');
    expect(link.searchParams.get('dates')).toBe('20260310/20260311'); // all day: ends the next morning
    expect(link.searchParams.get('details')).toMatch(/^Invoice #42 is in the shared drive\.\n\nOpen in Holon: http:\/\/localhost\/\S*t_/);
    expect(link.searchParams.get('details')).toContain(allDay.id);

    const timedLink = new URL((await w.ann('GET', `/tasks/${timed.id}/calendar`)).body.url);
    expect(timedLink.searchParams.get('dates')).toBe('20260310T234500/20260311T001500'); // half an hour, over midnight
    expect(timedLink.searchParams.get('ctz')).toBe('America/Chicago');
    expect(timedLink.searchParams.get('details')).toMatch(/^Open in Holon: /);
    expect(timedLink.toString()).toBe(googleCalendarUrl(timed, 'http://localhost', 'America/Chicago'));

    const none = await w.ann('GET', `/tasks/${undated.id}/calendar`);
    expectError(none, 422, 'invalid');
    expectError(await w.ann('POST', `/tasks/${undated.id}/calendar`), 422, 'invalid');
    expect((await w.get(w.ann, undated.id)).calendar_sent_at).toBeNull();

    // GET only makes the link. POST also records that it was sent.
    expect((await w.get(w.ann, allDay.id)).calendar_sent_at).toBeNull();
    const sent = await w.ann('POST', `/tasks/${allDay.id}/calendar`);
    expect(sent.status).toBe(200);
    expect(sent.body.url).toBe(link.toString());
    expect(sent.body.task).toMatchObject({ id: allDay.id, calendar_sent_at: expect.any(String) });
    expect(ids(sent.body.tasks)).toEqual([allDay.id]);
    expect((await w.ann('GET', `/tasks/${allDay.id}/events`)).body.events.map((e: any) => e.type)).toEqual(['created', 'calendar']);
  });

  it('exports everything the caller can see, with full notes, and nothing else', async () => {
    const w = await world();
    const mine = await w.task(w.ben, { title: 'ZQ Ben private', notes: 'Ben full notes '.repeat(60) });
    const shared = await w.task(w.ann, { title: 'ZQ shared by Ann', sharing: WORKSPACE, notes: 'Shared notes' });
    await w.task(w.ann, { title: 'ZEBRA Ann private', notes: 'ZEBRA private notes' });
    await w.ann('POST', '/templates', { name: 'ZEBRA private template' });
    await w.ann('POST', '/views', { name: 'ZEBRA private view' });

    const res = await w.ben('GET', '/export');
    expect(res.status).toBe(200);
    expect(Object.keys(res.body).sort()).toEqual(['app', 'exported_at', 'me', 'notes', 'properties', 'role', 'tasks', 'templates', 'users', 'views', 'workspace']);
    expect(res.body.me.id).toBe(w.ben.id);
    expect(ids(res.body.tasks)).toEqual(expect.arrayContaining([mine.id, shared.id]));
    expect(res.body.notes[mine.id]).toBe('Ben full notes '.repeat(60)); // all of it, not the excerpt
    expect(res.body.notes[shared.id]).toBe('Shared notes');
    expect(Object.keys(res.body.notes).every((id) => ids(res.body.tasks).includes(id))).toBe(true);
    expect(res.text).not.toContain('ZEBRA');
    expect(res.text).not.toContain('hash');
    expect((await w.ann('GET', '/export')).text).toContain('ZEBRA private notes');
  });

  it('clears the example content, keeping real work filed under it', async () => {
    const w = await world();
    const sample = await w.task(w.ben, { title: 'ZQ example project', sample: true, children: [{ title: 'ZQ example step', sample: true }] });
    const real = await w.task(w.ben, { title: 'ZQ real work', parent_id: sample.id });
    const annsSample = await w.task(w.ann, { title: 'ZQ Ann example', sample: true, sharing: WORKSPACE });

    const res = await w.ben('POST', '/samples/clear');
    expect(res.status).toBe(200);
    expect(res.body.cleared.tasks).toBeGreaterThanOrEqual(2);
    expect(res.body.removed).toEqual(expect.arrayContaining([sample.id]));
    expect(res.body.removed).not.toContain(real.id);
    expect(res.body.removed).not.toContain(annsSample.id); // a member clears only their own
    expect(res.body.tasks.find((t: any) => t.id === real.id)).toMatchObject({ parent_id: null, depth: 0 });
    expect(await w.get(w.ben, sample.id)).toBeNull();
    expect(await w.get(w.ben, annsSample.id)).not.toBeNull();
    expect((await w.ben('GET', '/bootstrap')).body.tasks.filter((t: any) => t.sample && t.owner_id === w.ben.id)).toEqual([]);
  });
});

// ---------------------------------------------------------------- properties and templates

describe('properties', () => {
  it('any member can create and edit one; names are unique', async () => {
    const w = await world();
    const made = await w.ben('POST', '/properties', { name: ' ZQ Stage ', type: 'select', description: 'Where it is', options: ['Plan', { label: 'Build', color: 'red' }] });
    expect(made.status).toBe(200);
    const stage = made.body.property;
    expect(stage).toMatchObject({ id: expect.stringMatching(/^p_/), name: 'ZQ Stage', type: 'select', description: 'Where it is', created_by: w.ben.id });
    expect(stage.options).toMatchObject([{ id: expect.stringMatching(/^o_/), label: 'Plan' }, { label: 'Build', color: 'red' }]);
    expect(ids((await w.cat('GET', '/properties')).body.properties)).toContain(stage.id);
    expect(ids((await w.claude('GET', '/bootstrap')).body.properties)).toContain(stage.id);

    expectError(await w.ann('POST', '/properties', { name: 'zq stage', type: 'text' }), 409, 'conflict');
    for (const bad of [{ name: '', type: 'text' }, { name: 'ZQ x', type: 'colour' }, { name: 'ZQ x' }, { name: 7, type: 'text' }, { name: 'ZQ x', type: 'select', options: 'Plan' }, { name: 'ZQ x', type: 'select', options: [{ colour: 'red' }] }]) {
      expect((await w.ann('POST', '/properties', bad)).status, JSON.stringify(bad)).toBe(422);
    }

    const renamed = await w.cat('PATCH', `/properties/${stage.id}`, { name: 'ZQ Phase', options: [{ id: stage.options[0].id, label: 'Planning' }, { id: stage.options[1].id, label: 'Build' }, 'Ship'] });
    expect(renamed.body.property).toMatchObject({ name: 'ZQ Phase', options: [{ id: stage.options[0].id, label: 'Planning' }, { id: stage.options[1].id }, { label: 'Ship' }] });
    expectError(await w.cat('PATCH', `/properties/${stage.id}`, { type: 'text' }), 422, 'invalid');
    expectError(await w.cat('PATCH', '/properties/p_nosuchprop22', { name: 'x' }), 404, 'not_found');
  });

  it('removing an option, or the property, updates every task that used it and says which', async () => {
    const w = await world();
    const stage = await w.property(w.ben, { name: 'ZQ Stage', type: 'select', options: ['Plan', 'Build'] });
    const parent = await w.task(w.ann, { title: 'Parent', sharing: WORKSPACE, props: { 'ZQ Stage': 'Plan' } });
    const child = await w.task(w.ann, { title: 'Child', parent_id: parent.id });
    const other = await w.task(w.ann, { title: 'Other', sharing: WORKSPACE, props: { 'ZQ Stage': 'Build' } });

    const res = await w.ann('PATCH', `/properties/${stage.id}`, { options: [{ id: stage.options[1].id, label: 'Build' }] });
    // The parent lost its own value; the child lost the value it inherited. Both are reported.
    expect(ids(res.body.tasks).sort()).toEqual([parent.id, child.id].sort());
    expect(res.body.tasks.find((t: any) => t.id === child.id).effective_props).toEqual({});
    expect((await w.get(w.ann, other.id)).props).toEqual({ [stage.id]: stage.options[1].id });

    // Only its creator or the workspace owner may delete a property.
    expectError(await w.cat('DELETE', `/properties/${stage.id}`), 403, 'forbidden');
    const dropped = await w.ben('DELETE', `/properties/${stage.id}`);
    expect(dropped.status).toBe(200);
    expect(ids(dropped.body.tasks)).toEqual([other.id]);
    expect(dropped.body.tasks[0]).toMatchObject({ props: {}, effective_props: {} });
    expect(ids((await w.ann('GET', '/properties')).body.properties)).not.toContain(stage.id);
    expectError(await w.ben('DELETE', `/properties/${stage.id}`), 404, 'not_found');
  });
});

describe('templates', () => {
  it('creates, shares, uses and deletes templates', async () => {
    const w = await world();
    const stage = await w.property(w.ann, { name: 'ZQ Stage', type: 'select', options: ['Plan', 'Build'] });
    const folder = (await w.ann('POST', '/templates', { name: 'ZQ folder', kind: 'folder', shared: true })).body.template;
    const made = await w.ann('POST', '/templates', {
      name: 'ZQ weekly report', parent_id: folder.id, shared: true, props: { 'ZQ Stage': 'Plan' },
      defaults: { title: 'Weekly report', due_in_days: 2, assignee_id: 'claude', notes: 'Use last week as the model.', status: 'in_progress' },
    });
    expect(made.status).toBe(200);
    const tpl = made.body.template;
    expect(tpl).toMatchObject({ id: expect.stringMatching(/^tpl_/), kind: 'template', parent_id: folder.id, shared: true, props: { [stage.id]: stage.options[0].id }, defaults: { title: 'Weekly report', due_in_days: 2, assignee_id: w.claude.id } });
    const secret = (await w.ann('POST', '/templates', { name: 'ZEBRA private template', parent_id: folder.id, defaults: { title: 'ZEBRA' } })).body.template;

    // Ben sees the shared ones, and can stamp a task from one.
    const listed = (await w.ben('GET', '/templates')).body.templates;
    expect(ids(listed)).toEqual(expect.arrayContaining([folder.id, tpl.id]));
    expect(ids(listed)).not.toContain(secret.id);
    const task = await w.task(w.ben, { template_id: tpl.id });
    expect(task).toMatchObject({ title: 'Weekly report', due_date: '2026-03-06', assignee_id: w.claude.id, status: 'in_progress', template_id: tpl.id, notes_excerpt: 'Use last week as the model.', props: { [stage.id]: stage.options[0].id } });
    expect((await w.ben('GET', `/tasks/${task.id}`)).body.notes).toBe('Use last week as the model.');
    expectError(await w.ben('POST', '/tasks', { template_id: secret.id }), 404, 'not_found');
    expectError(await w.ben('PATCH', `/templates/${secret.id}`, { name: 'x' }), 404, 'not_found');

    // Only its creator or the workspace owner may change a shared template.
    expectError(await w.ben('PATCH', `/templates/${tpl.id}`, { name: 'Mine now' }), 403, 'forbidden');
    expect((await w.ann('PATCH', `/templates/${tpl.id}`, { name: 'ZQ renamed', defaults: { title: 'Report' }, props_unset: ['ZQ Stage'] })).body.template).toMatchObject({ name: 'ZQ renamed', defaults: { title: 'Report' }, props: {} });
    for (const bad of [{ name: '' }, { name: 'ZQ x', props: ['a'] }, { name: 'ZQ x', defaults: 'none' }, { name: 'ZQ x', defaults: { notes: 5 } }, { name: 'ZQ x', parent_id: tpl.id }]) {
      expect((await w.ann('POST', '/templates', bad)).status, JSON.stringify(bad)).toBe(422);
    }

    // Ben puts a private template of his own in Ann's shared folder. Deleting the folder takes it too,
    // but Ann is told only about the ones she could see.
    const bens = (await w.ben('POST', '/templates', { name: 'ZQ Ben private in the folder', parent_id: folder.id })).body.template;
    expect(ids((await w.ann('GET', '/templates')).body.templates)).not.toContain(bens.id);
    const gone = await w.ann('DELETE', `/templates/${folder.id}`);
    expect(gone.body.removed.sort()).toEqual([folder.id, tpl.id, secret.id].sort());
    expect((await w.ben('GET', '/templates')).body.templates.filter((t: any) => t.name.startsWith('ZQ'))).toEqual([]);
    expect(w.ben.log.join('\n')).not.toContain('ZEBRA');
  });
});

// ---------------------------------------------------------------- concurrency and failures in storage

describe('concurrency', () => {
  /** Behaves like a store someone else is also writing to: it can refuse conditional writes, or let another request in first. */
  class Contended extends MemoryStore {
    /** Refuse this many conditional writes to a workspace document, as if another writer had got there first. */
    refuse = 0;
    /** Runs once, just before the next conditional write to a workspace document is attempted. */
    beforeNextWrite: (() => Promise<void>) | null = null;
    conditionalWrites = 0;

    async set<T>(key: string, value: T, cond?: WriteCondition): Promise<boolean> {
      if (key.endsWith('/data') && cond && (cond.ifNew || cond.ifMatch !== undefined)) {
        this.conditionalWrites++;
        if (this.beforeNextWrite) {
          const other = this.beforeNextWrite;
          this.beforeNextWrite = null;
          await other();
        }
        if (this.refuse > 0) {
          this.refuse--;
          return false;
        }
      }
      return super.set(key, value, cond);
    }
  }

  it('two changes that interleave both land', async () => {
    const store = new Contended();
    const w = await world({ store });
    const shared = await w.task(w.ann, { title: 'ZQ shared', sharing: WORKSPACE });

    // Ann's request has read the workspace and is about to save when Ben's whole request goes through.
    let bens: Res | null = null;
    store.beforeNextWrite = async () => {
      bens = await w.ben('POST', '/tasks', { title: 'ZQ from Ben', parent_id: shared.id });
    };
    store.conditionalWrites = 0;
    const anns = await w.ann('POST', '/tasks', { title: 'ZQ from Ann', parent_id: shared.id, notes: 'Ann notes' });

    expect(anns.status).toBe(201);
    expect(bens!.status).toBe(201);
    // Ann's first save was refused because the document had changed; her second, on fresh data, went in.
    expect(store.conditionalWrites).toBe(3);
    const children = (await w.ann('GET', `/tasks/${shared.id}`)).body.children;
    expect(titles(children).sort()).toEqual(['ZQ from Ann', 'ZQ from Ben']);
    // Each landed exactly once, with its own place, notes and history.
    expect(new Set(children.map((t: any) => t.position)).size).toBe(2);
    expect(anns.body.task.id).not.toBe(bens!.body.task.id);
    expect((await w.ann('GET', `/tasks/${anns.body.task.id}`)).body.notes).toBe('Ann notes');
    for (const t of children) expect((await w.ann('GET', `/tasks/${t.id}/events`)).body.events.map((e: any) => e.type)).toEqual(['created']);
    // Ann's answer was built from the data as saved, so it already shows Ben's task under the parent.
    expect(anns.body.tasks.find((t: any) => t.id === shared.id)).toMatchObject({ child_count: 2 });
  });

  it('a change whose first save is refused is applied once, not twice', async () => {
    const store = new Contended();
    const w = await world({ store });
    const t = await w.task(w.ann, { title: 'ZQ counter', sharing: WORKSPACE });

    store.refuse = 1;
    const comment = await w.ben('POST', `/tasks/${t.id}/comments`, { body: 'Once only' });
    expect(comment.status).toBe(201);
    expect(comment.body.task.comment_count).toBe(1);
    expect((await w.ann('GET', `/tasks/${t.id}/events`)).body.events.filter((e: any) => e.type === 'comment')).toHaveLength(1);

    store.refuse = 3;
    const renamed = await w.ben('PATCH', `/tasks/${t.id}`, { title: 'ZQ renamed after three refusals' });
    expect(renamed.status).toBe(200);
    expect((await w.ann('GET', `/tasks/${t.id}/events`)).body.events.filter((e: any) => e.type === 'renamed')).toHaveLength(1);
  });

  it('several people changing things at the same moment all succeed', async () => {
    const w = await world();
    const parent = await w.task(w.ann, { title: 'ZQ busy', sharing: WORKSPACE });
    const results = await Promise.all([
      w.ann('POST', '/tasks', { title: 'ZQ a', parent_id: parent.id }),
      w.ben('POST', '/tasks', { title: 'ZQ b', parent_id: parent.id }),
      w.cat('POST', '/tasks', { title: 'ZQ c', parent_id: parent.id }),
      w.ben('PATCH', `/tasks/${parent.id}`, { due_date: '2026-03-20' }),
      w.cat('POST', `/tasks/${parent.id}/comments`, { body: 'Busy day' }),
    ]);
    expect(results.map((r) => r.status)).toEqual([201, 201, 201, 200, 201]);
    const detail = (await w.ann('GET', `/tasks/${parent.id}`)).body;
    expect(titles(detail.children).sort()).toEqual(['ZQ a', 'ZQ b', 'ZQ c']);
    expect(detail.task).toMatchObject({ due_date: '2026-03-20', comment_count: 1, child_count: 3 });
    expect((await w.ann('GET', `/tasks/${parent.id}/events`)).body.events.map((e: any) => e.type).sort()).toEqual(['comment', 'created', 'due']);
  });

  it('gives up cleanly when the store never lets a write through: 409, nothing saved, no side effects', async () => {
    const store = new Contended();
    const w = await world({ store });
    const t = await w.task(w.ann, { title: 'ZQ stuck', notes: 'Original' });
    const eventsBefore = (await w.ann('GET', `/tasks/${t.id}/events`)).body.events;

    store.refuse = 99;
    store.conditionalWrites = 0;
    const res = await w.ann('PATCH', `/tasks/${t.id}`, { title: 'Never saved', notes: 'Never written' });
    expectError(res, 409, 'conflict');
    expect(res.body.error.message).toBe('Several changes arrived at once and this one could not be saved. Please try again.');
    expect(store.conditionalWrites).toBe(CAS_ATTEMPTS);
    expectError(await w.ann('POST', `/tasks/${t.id}/comments`, { body: 'Lost?' }), 409, 'conflict');

    store.refuse = 0;
    // Notes and history are written only after the save succeeds, so neither moved.
    const after = (await w.ann('GET', `/tasks/${t.id}`)).body;
    expect(after).toMatchObject({ notes: 'Original', task: { title: 'ZQ stuck', comment_count: 0 } });
    expect((await w.ann('GET', `/tasks/${t.id}/events`)).body.events).toEqual(eventsBefore);
  });

  it('a refused rule leaves no trace: no save, no notes, no history', async () => {
    const store = new Contended();
    const w = await world({ store });
    const t = await w.task(w.ann, { title: 'ZQ steady', notes: 'Original', sharing: WORKSPACE });
    const before = (await store.get(KEY.data(w.workspaceId)))!.etag;
    store.conditionalWrites = 0;

    expectError(await w.ben('PATCH', `/tasks/${t.id}`, { title: 'Half applied', notes: 'Half applied', sharing: PRIVATE }), 403, 'forbidden');
    expectError(await w.ann('PATCH', `/tasks/${t.id}`, { title: 'Half applied', notes: 'Half applied', due_date: 'never' }), 422, 'invalid');
    expectError(await w.ann('POST', '/tasks', { title: 'ZQ half', notes: 'x', children: [{ title: '' }] }), 422, 'invalid');

    expect(store.conditionalWrites).toBe(0);
    expect((await store.get(KEY.data(w.workspaceId)))!.etag).toBe(before);
    expect((await w.ann('GET', `/tasks/${t.id}`)).body).toMatchObject({ notes: 'Original', task: { title: 'ZQ steady', sharing: WORKSPACE } });
    expect((await w.ann('GET', '/tasks?q=ZQ%20half')).body.total).toBe(0);
  });
});

describe('when writing notes or history fails after the save', () => {
  /** A store whose notes or activity writes can be made to fail, as an outage would. */
  class Faulty extends MemoryStore {
    failNotes = false;
    failEvents = false;
    async setText(key: string, text: string): Promise<void> {
      if (this.failNotes && key.includes('/notes/')) throw new Error('notes store is down');
      return super.setText(key, text);
    }
    async set<T>(key: string, value: T, cond?: WriteCondition): Promise<boolean> {
      if (this.failEvents && key.includes('/events/')) throw new Error('activity store is down');
      return super.set(key, value, cond);
    }
  }

  it('logs it and carries on: the change itself is saved', async () => {
    const store = new Faulty();
    const w = await world({ store });
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const t = await w.task(w.ann, { title: 'ZQ before the outage', notes: 'Original' });

    store.failNotes = true;
    store.failEvents = true;
    const res = await w.ann('PATCH', `/tasks/${t.id}`, { title: 'ZQ renamed during the outage', notes: 'These will not be stored' });
    expect(res.status).toBe(200);
    expect(res.body.task.title).toBe('ZQ renamed during the outage');
    const created = await w.ann('POST', '/tasks', { title: 'ZQ created during the outage', notes: 'Lost notes' });
    expect(created.status).toBe(201);
    expect(errors.mock.calls.map((c) => String(c[0]))).toEqual(expect.arrayContaining([expect.stringContaining('notes write failed'), expect.stringContaining('activity write failed')]));

    store.failNotes = false;
    store.failEvents = false;
    expect((await w.ann('GET', `/tasks/${t.id}`)).body).toMatchObject({ task: { title: 'ZQ renamed during the outage' }, notes: 'Original' });
    expect(await w.get(w.ann, created.body.task.id)).toMatchObject({ title: 'ZQ created during the outage' });
    // Nothing else broke: the next change records normally.
    await w.ann('PATCH', `/tasks/${t.id}`, { status: 'in_progress' });
    expect((await w.ann('GET', `/tasks/${t.id}/events`)).body.events.map((e: any) => e.type)).toEqual(['created', 'status']);
  });

  it('but does not pretend a comment was saved when its text was not', async () => {
    const store = new Faulty();
    const w = await world({ store });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const t = await w.task(w.ann, { title: 'ZQ discuss' });
    store.failEvents = true;
    const res = await w.ann('POST', `/tasks/${t.id}/comments`, { body: 'Did this arrive?' });
    expectError(res, 500, 'internal');
    expect(res.body.error.message).toBe('The comment could not be saved. Please try again.');
  });

  it('answers 500 in plain words when the store itself is down, without leaking the cause', async () => {
    class Down extends MemoryStore {
      broken = false;
      async get<T>(key: string) {
        if (this.broken) throw new Error('ECONNRESET talking to blob store at 10.0.0.12 with token sk-internal');
        return super.get<T>(key);
      }
    }
    const store = new Down();
    const w = await world({ store });
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    store.broken = true;
    const res = await w.ann('GET', '/bootstrap');
    expectError(res, 500, 'internal');
    expect(res.body.error.message).toBe('Something went wrong on our side. Please try again.');
    expect(res.text).not.toContain('ECONNRESET');
    expect(res.text).not.toContain('sk-internal');
    expect(errors).toHaveBeenCalled();
  });
});
