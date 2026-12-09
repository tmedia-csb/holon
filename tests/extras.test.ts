// Tests for three later additions to the server: the setup endpoint that switches Google sign-in on,
// the rule that an unaddressed sign-in link cannot become an existing person, and saving under many
// simultaneous writers.
import { describe, expect, it } from 'vitest';
import { createApp, type AppDeps, type AppEnv } from '../server/app';
import { MemoryStore } from '../server/store';

const SECRET = 'test-bootstrap-secret';
const CLIENT_ID = '1234567890-abcdefg123456.apps.googleusercontent.com';

function server(options: { env?: Partial<AppEnv>; verifyGoogle?: AppDeps['verifyGoogle'] } = {}) {
  let clock = Date.parse('2026-03-04T15:00:00.000Z');
  const env: AppEnv = {
    sessionSecret: 'test-session-secret',
    googleClientId: null,
    bootstrapSecret: SECRET,
    allowedDomains: ['example.test'],
    workspaceName: 'Test Co',
    timezone: 'America/Chicago',
    appName: 'Holon',
    starterContent: true,
    environment: 'production',
    ...options.env,
  };
  const app = createApp({ store: new MemoryStore(), env, verifyGoogle: options.verifyGoogle, now: () => new Date((clock += 1000)) });
  const call = async (method: string, route: string, body?: unknown, headers: Record<string, string> = {}) => {
    const res = await app.request(`/api/v1${route}`, {
      method,
      headers: { ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...headers },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let json: any = null;
    try {
      json = JSON.parse(text);
    } catch {
      // not JSON
    }
    return { status: res.status, body: json, cookie: (res.headers.get('set-cookie') ?? '').split(';')[0] };
  };
  const boot = { authorization: `Bearer ${SECRET}` };
  const link = async (email?: string) => (await call('POST', '/auth/links', email ? { email } : {}, boot)).body.token as string;
  return { call, boot, link };
}

describe('POST /setup', () => {
  it('needs the bootstrap secret', async () => {
    const s = server();
    expect((await s.call('POST', '/setup', { google_client_id: CLIENT_ID })).status).toBe(401);
    expect((await s.call('POST', '/setup', { google_client_id: CLIENT_ID }, { authorization: 'Bearer wrong' })).status).toBe(401);
  });

  it('switches Google sign-in on and off without a deploy', async () => {
    const s = server();
    expect((await s.call('GET', '/config')).body.google_client_id).toBeNull();
    // Off: the sign-in route does not exist.
    expect((await s.call('POST', '/auth/google', { credential: 'x' })).status).toBe(404);

    const on = await s.call('POST', '/setup', { google_client_id: ` ${CLIENT_ID} ` }, s.boot);
    expect(on.status).toBe(200);
    expect(on.body.google_client_id).toBe(CLIENT_ID);
    expect((await s.call('GET', '/config')).body.google_client_id).toBe(CLIENT_ID);

    const off = await s.call('POST', '/setup', { google_client_id: '' }, s.boot);
    expect(off.body.google_client_id).toBeNull();
    expect((await s.call('GET', '/config')).body.google_client_id).toBeNull();
  });

  it('refuses something that is not a Google client ID', async () => {
    const s = server();
    expect((await s.call('POST', '/setup', { google_client_id: 'not-a-client-id' }, s.boot)).status).toBe(422);
    expect((await s.call('POST', '/setup', { google_client_id: 42 }, s.boot)).status).toBe(422);
    expect((await s.call('POST', '/setup', {}, s.boot)).status).toBe(422);
  });

  it('lets a Workspace account sign in with Google once it is on, and only a Workspace account', async () => {
    const profiles: Record<string, { email: string; hd: string | null; email_verified: boolean }> = {
      work: { email: 'ann@example.test', hd: 'example.test', email_verified: true },
      personal: { email: 'ann@example.test', hd: null, email_verified: true },
      elsewhere: { email: 'eve@other.test', hd: 'other.test', email_verified: true },
      unverified: { email: 'ann@example.test', hd: 'example.test', email_verified: false },
    };
    const s = server({ verifyGoogle: async (credential) => ({ name: 'Ann', picture: null, ...profiles[credential] }) });
    await s.call('POST', '/setup', { google_client_id: CLIENT_ID }, s.boot);
    const origin = { origin: 'http://localhost' };

    expect((await s.call('POST', '/auth/google', { credential: 'personal' }, origin)).status).toBe(403);
    expect((await s.call('POST', '/auth/google', { credential: 'elsewhere' }, origin)).status).toBe(403);
    expect((await s.call('POST', '/auth/google', { credential: 'unverified' }, origin)).status).toBe(403);

    const ok = await s.call('POST', '/auth/google', { credential: 'work' }, origin);
    expect(ok.status).toBe(200);
    expect(ok.cookie).toMatch(/^facet_session=/);
    const me = await s.call('GET', '/me', undefined, { cookie: ok.cookie });
    expect(me.body.me.email).toBe('ann@example.test');
    expect(me.body.role).toBe('owner');
  });

  it('prefers a client ID set in the environment', async () => {
    const s = server({ env: { googleClientId: '99-env.apps.googleusercontent.com' } });
    await s.call('POST', '/setup', { google_client_id: CLIENT_ID }, s.boot);
    expect((await s.call('GET', '/config')).body.google_client_id).toBe('99-env.apps.googleusercontent.com');
  });
});

describe('GET /setup', () => {
  it('needs the bootstrap secret, and stays shut on a site that has none', async () => {
    const s = server();
    expect((await s.call('GET', '/setup')).status).toBe(401);
    expect((await s.call('GET', '/setup', undefined, { authorization: 'Bearer wrong' })).status).toBe(401);
    const none = server({ env: { bootstrapSecret: null } });
    expect((await none.call('GET', '/setup', undefined, s.boot)).status).toBe(401);
    // A signed-in owner is not the operator.
    const ann = await s.call('POST', '/auth/link', { token: await s.link(), email: 'ann@example.test', name: 'Ann' });
    expect((await s.call('GET', '/setup', undefined, { cookie: ann.cookie })).status).toBe(401);
  });

  it('says how the site is set up and whether anyone has joined, without creating anything', async () => {
    const s = server();
    const fresh = await s.call('GET', '/setup', undefined, s.boot);
    expect(fresh.status).toBe(200);
    expect(fresh.body).toEqual({ app_name: 'Holon', environment: 'production', google_client_id: null, starter_content: true, workspace: null });
    // Asking did not create the workspace.
    expect((await s.call('GET', '/setup', undefined, s.boot)).body.workspace).toBeNull();

    await s.call('POST', '/setup', { google_client_id: CLIENT_ID }, s.boot);
    await s.call('POST', '/auth/link', { token: await s.link(), email: 'ann@example.test', name: 'Ann' });
    await s.call('POST', '/auth/link', { token: await s.link(), email: 'ben@example.test', name: 'Ben' });
    const later = await s.call('GET', '/setup', undefined, s.boot);
    expect(later.body).toEqual({
      app_name: 'Holon', environment: 'production', google_client_id: CLIENT_ID, starter_content: true,
      workspace: { name: 'Test Co', allowed_domains: ['example.test'], people: 2, has_owner: true, agents: 1 },
    });
    // It names no person and holds no secret.
    const text = JSON.stringify(later.body);
    for (const hidden of ['ann@', 'ben@', 'Ann', 'Ben', SECRET, 'test-session-secret']) expect(text).not.toContain(hidden);
  });
});

describe('a site that starts empty', () => {
  it('is set up before anyone signs in, and the first person in owns an empty workspace', async () => {
    const s = server({
      env: { starterContent: false },
      verifyGoogle: async () => ({ name: 'Ann Archer', picture: null, email: 'ann@example.test', hd: 'example.test', email_verified: true }),
    });
    // The operator switches Google sign-in on and makes the agent's token. Neither needs a person.
    await s.call('POST', '/setup', { google_client_id: CLIENT_ID }, s.boot);
    const made = await s.call('POST', '/tokens', { name: 'Claude, before anyone', as: 'claude' }, s.boot);
    expect(made.status).toBe(200);
    const claude = { authorization: `Bearer ${made.body.token}` };

    const before = await s.call('GET', '/setup', undefined, s.boot);
    expect(before.body).toMatchObject({ starter_content: false, google_client_id: CLIENT_ID, workspace: { people: 0, has_owner: false, agents: 1 } });
    const agentView = (await s.call('GET', '/bootstrap', undefined, claude)).body;
    expect(agentView.users.map((u: { kind: string }) => u.kind)).toEqual(['agent']);
    expect([agentView.properties, agentView.templates, agentView.views, agentView.tasks]).toEqual([[], [], [], []]);

    // The agent being there first does not make it the owner, and does not fill the workspace.
    const ann = await s.call('POST', '/auth/google', { credential: 'from-google' }, { origin: 'http://localhost' });
    expect(ann.status).toBe(200);
    expect(ann.body.role).toBe('owner');
    const boot = (await s.call('GET', '/bootstrap', undefined, { cookie: ann.cookie })).body;
    expect([boot.properties, boot.templates, boot.views, boot.tasks]).toEqual([[], [], [], []]);
    expect(boot.users.map((u: { name: string }) => u.name).sort()).toEqual(['Ann Archer', 'Claude']);
    expect((await s.call('GET', '/setup', undefined, s.boot)).body.workspace).toMatchObject({ people: 1, has_owner: true, agents: 1 });

    // The token made before she arrived still works, and she can hand the agent a task.
    const task = await s.call('POST', '/tasks', { title: 'First task for Claude', assignee_id: made.body.api_token.user_id }, { cookie: ann.cookie, origin: 'http://localhost' });
    expect(task.status).toBe(201);
    expect((await s.call('GET', '/bootstrap', undefined, claude)).body.tasks.map((t: { title: string }) => t.title)).toEqual(['First task for Claude']);
  });
});

describe('sign-in links and existing people', () => {
  it('an unaddressed link lets a new person in, but cannot become someone who already has an account', async () => {
    const s = server();
    const first = await s.call('POST', '/auth/link', { token: await s.link(), email: 'ann@example.test', name: 'Ann' });
    expect(first.status).toBe(200);

    // A second unaddressed link, used with Ann's address: refused, and the link is not used up by the attempt.
    const token = await s.link();
    const steal = await s.call('POST', '/auth/link', { token, email: 'ann@example.test', name: 'Not Ann' });
    expect(steal.status).toBe(403);
    expect(steal.cookie).toBe('');

    // The same link still works for someone new.
    const ben = await s.call('POST', '/auth/link', { token, email: 'ben@example.test', name: 'Ben' });
    expect(ben.status).toBe(200);
    expect((await s.call('GET', '/me', undefined, { cookie: ben.cookie })).body.role).toBe('member');
  });

  it('a link made for an address signs that existing person back in', async () => {
    const s = server();
    await s.call('POST', '/auth/link', { token: await s.link(), email: 'ann@example.test', name: 'Ann' });
    const again = await s.call('POST', '/auth/link', { token: await s.link('ann@example.test'), email: 'ann@example.test', name: 'Ann' });
    expect(again.status).toBe(200);
    const me = await s.call('GET', '/me', undefined, { cookie: again.cookie });
    expect(me.body.me.email).toBe('ann@example.test');
    expect(me.body.role).toBe('owner');
  });
});

describe('many writers at once', () => {
  it('twenty simultaneous creates all land', async () => {
    const s = server();
    const ann = await s.call('POST', '/auth/link', { token: await s.link(), email: 'ann@example.test', name: 'Ann' });
    const headers = { cookie: ann.cookie, origin: 'http://localhost' };
    const results = await Promise.all(
      Array.from({ length: 20 }, (_, i) => s.call('POST', '/tasks', { title: `Simultaneous ${i + 1}` }, headers)),
    );
    expect(results.map((r) => r.status)).toEqual(Array(20).fill(201));
    const found = await s.call('GET', '/tasks?q=Simultaneous', undefined, { cookie: ann.cookie });
    expect(found.body.total).toBe(20);
    expect(new Set(found.body.tasks.map((t: { id: string }) => t.id)).size).toBe(20);
  });
});

describe('link properties', () => {
  it('keeps ordinary links, adds https to a bare address, and refuses anything that could run code', async () => {
    const s = server();
    const ann = await s.call('POST', '/auth/link', { token: await s.link(), email: 'ann@example.test', name: 'Ann' });
    const h = { cookie: ann.cookie, origin: 'http://localhost' };
    const prop = (await s.call('POST', '/properties', { name: 'Doc', type: 'url' }, h)).body.property;
    const make = (value: string) => s.call('POST', '/tasks', { title: 'Link check', props: { Doc: value } }, h);

    expect((await make('https://example.test/a')).body.task.props[prop.id]).toBe('https://example.test/a');
    expect((await make('example.test/a')).body.task.props[prop.id]).toBe('https://example.test/a');
    expect((await make('example.test:8080/a')).body.task.props[prop.id]).toBe('https://example.test:8080/a');
    expect((await make('mailto:ann@example.test')).body.task.props[prop.id]).toBe('mailto:ann@example.test');
    for (const bad of ['javascript:alert(1)', ' JavaScript:alert(1)', 'data:text/html,<script>1</script>', 'vbscript:x', 'file:///etc/passwd']) {
      expect((await make(bad)).status, bad).toBe(422);
    }
  });
});
