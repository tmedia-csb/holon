# Holon server: build spec (written when the product was called Facet)

Facet is a task manager. People use it through a React app; Claude uses it through the same HTTP API.
The rules of the product (nesting, inherited metadata, visibility, filters, recurrence, every mutation) are
already written and type-checked in `shared/`. **Read `shared/types.ts`, `shared/tree.ts`, `shared/ops.ts`,
`shared/filter.ts` and `shared/recurrence.ts` first.** The server is a thin shell around them: HTTP, identity,
persistence. Do not re-implement a rule that `shared/` already has; call it.

## What to build

```
server/store.ts        Store interface, MemoryStore (tests), FileStore (local dev), JSON compare-and-swap helper
server/blobStore.ts    Netlify Blobs implementation of Store
server/repo.ts         Typed documents on top of a Store (see "Storage")
server/auth.ts         Sessions, Google ID-token check, API tokens, one-time sign-in links
server/app.ts          createApp(deps) -> Hono app serving /api/v1/*
server/guide.ts        The Markdown guide served at GET /api/v1/guide (how an agent uses the API, with curl examples)
netlify/functions/api.mts   Netlify Functions v2 entry: picks the store by environment, calls app.fetch
tests/core.test.ts     Vitest for shared/ (tree, ops, filter, recurrence)
tests/api.test.ts      Vitest for the HTTP API against MemoryStore, via app.request()
```

Stack already installed: `hono`, `jose`, `zod` (optional), `@netlify/blobs`, `@netlify/functions`, `vitest`,
TypeScript 7 (`npm run typecheck`), Node 24. Do not add dependencies without a strong reason.

## Storage

One `Store` interface, three implementations.

```ts
interface Store {
  get<T>(key: string): Promise<{ value: T; etag: string } | null>;          // strongly consistent
  set<T>(key: string, value: T, cond?: { ifMatch?: string; ifNew?: boolean }): Promise<boolean>; // false = condition failed
  getText(key: string): Promise<string | null>;
  setText(key: string, text: string): Promise<void>;
  delete(key: string): Promise<void>;
}
```

- `BlobStore`: `getStore({ name, consistency: 'strong' })`; `getWithMetadata(key, { type: 'json' })` for value + etag;
  `setJSON(key, value, { onlyIfMatch: etag })` / `{ onlyIfNew: true }`, whose result has `.modified`. This exact pattern
  already runs in production on this account.
- `FileStore`: JSON files under `.local-data/` in the repo (gitignored; add it to `.gitignore`), etag = content hash.
  Used whenever the function runs under `netlify dev`. Do not depend on the CLI's blob emulation.
- `MemoryStore`: a Map. Tests only.

Documents:

| Key | Holds |
|---|---|
| `global` | `{ users: User[], workspaces: Workspace[], tokens: StoredToken[], links: LoginLink[] }` |
| `ws/<workspaceId>/data` | `WorkspaceData` (properties, templates, views, tasks) |
| `ws/<workspaceId>/notes/<taskId>` | The task's notes, Markdown text |
| `ws/<workspaceId>/events/<taskId>` | `TaskEvent[]`, oldest first |

Every JSON write is compare-and-swap with retry (up to 6 attempts): read, run the mutation on a fresh copy, write
`ifMatch` the etag just read (or `ifNew`), and start over if the write is refused. A mutation function may run more
than once, so it must not have outside effects. Apply an op's `Effects` (events to append, notes to write, copy or
delete) only after the data write succeeds. If a notes or events write fails after that, log it and carry on.

`StoredToken` = `ApiToken` + `hash` (SHA-256 hex of the token). `LoginLink` = `{ id, hash, created_at, expires_at, used_at }`.
Never store a token or link in the clear, and never return `hash`.

## Environments

The function entry decides, per request:

- **local**: `process.env.NETLIFY_DEV === 'true'` or host is `localhost` / `127.0.0.1`. Store = `FileStore`. Dev login on.
- **production**: the request host equals the host of `context.site.url` (Functions v2 `Context`), or is listed in the
  comma-separated env `FACET_PROD_HOSTS`. Store = Blobs store `facet-prod`.
- **preview**: anything else. Store = Blobs store `facet-preview`. Preview deploys must never read or write production data.

Env vars (read with `process.env`): `SESSION_SECRET` (required outside local; local falls back to a fixed dev value),
`GOOGLE_CLIENT_ID` (optional; Google sign-in is off without it), `FACET_BOOTSTRAP_SECRET` (optional),
`FACET_ALLOWED_DOMAINS` (default empty: nobody can join until it is set), `FACET_WORKSPACE_NAME` (default `Workspace`), `FACET_TIMEZONE`
(default `America/Chicago`), `FACET_APP_NAME` (default `Holon`, from `shared/brand.ts`), `FACET_PROD_HOSTS`,
`FACET_STARTER_CONTENT` (`on` or `off`, default on; any other value makes the function answer 500 with a message
that names the setting, the same way a missing `SESSION_SECRET` does), `FACET_LOCAL_DATA` (local only: the folder
the `FileStore` writes to, default `.local-data`).

`createApp(deps)` takes everything it needs as arguments so tests can inject:
`{ store, env: { sessionSecret, googleClientId, bootstrapSecret, allowedDomains, workspaceName, timezone, appName, starterContent, environment },
verifyGoogle?: (credential) => Promise<{ email, name, picture, hd, email_verified }>, now?: () => Date }`.

`GET /setup` with `Authorization: Bearer <FACET_BOOTSTRAP_SECRET>` answers
`{ app_name, environment, google_client_id, starter_content, workspace }`, where `workspace` is null until it has been
created and otherwise `{ name, allowed_domains, people, has_owner, agents }`. It creates nothing, names no person and
holds no secret. `POST /setup` with the same secret sets or clears the Google client ID.

## Identity

- There is one workspace for now. If `global.workspaces` is empty, the first request creates it (name, allowed domains
  and time zone from env, `week_starts_on: 0`) together with one agent user `{ kind: 'agent', name: 'Claude', email: null }`
  who is a member with role `member`.
- **Joining.** When a human signs in and is not yet a member: their email's domain must be in `workspace.allowed_domains`,
  else 403 with a plain message. The first human to join gets role `owner`; later ones `member`. On the owner's first join
  run `seedOwner(data, ctx, fx, { claudeId })` from `shared/starter.ts`; on a later member's first join run
  `seedMember(data, ctx, fx)`. Both are filled in separately; call them and do not test their content.
  When `env.starterContent` is false neither is called, and the workspace starts empty for everyone who joins.
- **Sessions.** Cookie `facet_session`: a JWT (HS256, `jose`) with `sub` = user id, 30 days. `HttpOnly; Path=/; SameSite=Lax`,
  plus `Secure` outside local.
- **Google.** `POST /auth/google { credential }`: verify the ID token with `jose` (`createRemoteJWKSet` on
  `https://www.googleapis.com/oauth2/v3/certs`, issuer `https://accounts.google.com` or `accounts.google.com`,
  audience = `GOOGLE_CLIENT_ID`). Require `email_verified === true`. Then join as above.
- **Dev login.** `POST /auth/dev { email, name }`: local only (404 elsewhere).
- **One-time link.** `POST /auth/links` with `Authorization: Bearer <FACET_BOOTSTRAP_SECRET>` creates a link valid 72 hours
  and returns `{ token, path: '/welcome?token=…', expires_at }`. `POST /auth/link { token, email, name }` signs in with it:
  the link must be unused and unexpired, the email's domain must be allowed, and the link is marked used. A link is the
  way in before Google sign-in is configured.
- **API tokens.** `fct_` + 40 random characters (`randomString` from `shared/ids.ts`). `Authorization: Bearer fct_…`.
  `POST /tokens { name, as? }`: `as` omitted or `"me"` makes a token for the caller; `as` = an agent's user id, or the name
  `"claude"`, makes a token for that agent and needs role `owner`. The bootstrap secret may also call `POST /tokens` to mint
  an **agent** token (never a human one), so Claude can be wired up before any person has signed in. The token string is
  returned once. `GET /tokens` lists the caller's own tokens, plus agent tokens for an owner. `DELETE /tokens/:id` revokes.
  Update `last_used_at` at most once every 10 minutes per token to avoid a write per request.
- **Request auth.** Bearer token first, then the session cookie. For cookie-authenticated requests that change anything,
  require the `Origin` header's host to equal the request host when `Origin` is present, and a JSON content type on
  requests with a body. Anything else: 401 `{ error: { code: 'unauthenticated', message } }`.
- Compare secrets in constant time.

## API

Base path `/api/v1`. JSON in, JSON out. Errors: `{ "error": { "code": string, "message": string } }` with the
status from `OpError.status` (404, 403, 422, 409), 400 for unparseable input, 401, 500. Messages are plain English;
the app shows them to people as they are.

The op context for a request: `{ actor, role, workspace, users (all workspace members' User records), now, today, newId }`.
`today` = the `today` query/body parameter if it is a valid date, else `todayIn(workspace.timezone)`.

Reading tasks always goes: `projectForViewer(data.tasks, viewer.id, { humanMemberIds })` then `materialize(...)`.
Never return a task that projection leaves out. After a mutation, re-project and return the touched tasks the caller can see.

Mutation responses include `tasks: Task[]` (every task created or changed by the call that the caller can see, with
computed fields) and `removed: ID[]` where relevant, so a client can patch its cache without reloading.

Public:
- `GET /config` -> `PublicConfig`
- `GET /guide` -> `text/markdown`
- `POST /auth/google`, `POST /auth/dev`, `POST /auth/link`, `POST /auth/logout`, `POST /auth/links` (bootstrap secret)

Signed in:
- `GET /bootstrap` -> `Bootstrap` (me, role, workspace, users, properties, templates via `projectTemplates`, views via
  `projectViews`, tasks, today, server_time)
- `GET /me`, `PATCH /me { name }`, `GET /users`
- `PATCH /workspace { name?, timezone?, week_starts_on?, allowed_domains? }` (owner only)
- `GET /export` -> everything the caller can see, as one JSON document, including notes

Tasks:
- `GET /tasks` -> `{ tasks, total }`. Query parameters, all optional: `view` (a view id: applies its resolved filter,
  `show_closed` and sort), `filter` (URL-encoded JSON `FilterGroup`), `q` (case-insensitive text in title and notes
  excerpt), `status` (`open`, `closed`, or a comma list of statuses), `assignee` (`me`, `none`, a user id, name or email),
  `parent` (a task id, or `none` for top level), `ancestor` (a task id), `due` (a `DatePreset`), `include_closed`
  (`true` to include complete and skipped; closed tasks are left out by default unless `status`, `view` or `filter` asks
  for them), `sort` (for example `due_date:asc,title:asc`), `limit` (default 500, max 5000), `offset`, `today`.
- `POST /tasks/query` -> same result, with `{ filter?, view_id?, q?, include_closed?, sort?, limit?, offset?, today? }` in the body.
- `POST /tasks` (`CreateTaskInput`, `children` may nest) -> `{ task, tasks }` (201)
- `GET /tasks/:id` -> `{ task, notes, children, ancestors }` (`children` = direct children, `ancestors` = the visible ones)
- `PATCH /tasks/:id` (`UpdateTaskInput`) -> `{ task, spawned, next_due, tasks }`
- `POST /tasks/:id/move` (`MoveInput`) -> `{ task, tasks }`
- `POST /tasks/:id/duplicate` (`DuplicateInput`) -> `{ task, tasks }` (201)
- `DELETE /tasks/:id` -> `{ removed }` (moves the task and its subtasks to the trash)
- `GET /trash` -> `{ tasks }` (from `trashRoots`), `POST /tasks/:id/restore` -> `{ task, tasks }`,
  `DELETE /tasks/:id/purge` -> `{ removed }` (also delete their notes and events)
- `GET /tasks/:id/notes` -> `{ notes }`
- `GET /tasks/:id/events` -> `{ events }`
- `POST /tasks/:id/comments { body }` -> `{ event, task }` (201; uses `noteComment`)
- `GET /tasks/:id/calendar` -> `{ url }`: a Google Calendar "create event" link
  (`https://calendar.google.com/calendar/render?action=TEMPLATE&text=…&dates=…&details=…&ctz=…`). No due date -> 422.
  Date only -> an all-day event (`dates=YYYYMMDD/YYYYMMDD` of the next day). With `due_time` -> 30 minutes starting then,
  local time with `ctz` = workspace time zone. `details` = notes excerpt, a blank line, `Open in Facet: <origin>/t/<id>`.
  `POST /tasks/:id/calendar` -> `{ url, task, tasks }` and records `calendar_sent` on the task.

Properties (any member may create and edit; delete follows `deleteProperty`):
- `GET /properties`, `POST /properties` -> `{ property }`, `PATCH /properties/:id` -> `{ property, tasks }`,
  `DELETE /properties/:id` -> `{ tasks }`

Views:
- `GET /views` -> `{ views }` (projected), `POST /views`, `PATCH /views/:id`, `POST /views/:id/duplicate` -> `{ view }`,
  `DELETE /views/:id` -> `{ removed }`
- `GET /views/:id/tasks` -> `{ view, tasks, context }`: `tasks` = the matches in the view's sort order, `context` = the
  ancestor tasks `evaluateView` adds in tree mode

Templates:
- `GET /templates` -> `{ templates }`, `POST /templates`, `PATCH /templates/:id` -> `{ template }`,
  `DELETE /templates/:id` -> `{ removed }`

Other:
- `GET /tokens`, `POST /tokens`, `DELETE /tokens/:id`
- `POST /samples/clear` -> `{ cleared: { tasks, views, templates }, removed }`

## Tests (required)

`npm test` must pass and `npm run typecheck` must be clean. Cover at least:

- **Visibility, adversarially.** Two humans and the Claude agent. A private task of A's is absent from B's bootstrap,
  `GET /tasks`, `GET /tasks/:id` (404), `PATCH`, `move`, `duplicate`, `DELETE`, notes, events, comments, calendar and
  export. Sharing with B, assigning to B, sharing with the workspace, and a child inheriting each of those all make it
  appear. A child set to `private` under a shared parent stays hidden. A task assigned to Claude shows in Claude's token
  view with its subtasks but not its parent; `workspace` sharing does not reach the agent. B cannot change sharing on or
  delete A's task. A hidden parent's title never appears in any response to B (check `path` and `ctx`).
- **Inheritance.** A parent's property value appears in the child's `effective_props` with `inherited_from`; a child's own
  value wins; an own `null` blocks it; `props_unset` restores it; moving a child re-resolves it; property names and option
  labels are accepted in place of ids.
- **Nesting limits.** Depth 5 allowed, 6 refused, on create and on move; no cycles.
- **Recurrence.** Both modes, both anchors, a late completion rolling forward, `ends_on`, subtasks reset or copied with
  their dates shifted.
- **Filters and views.** Each field kind, date presets, `@me`, nested groups, a child view narrowing its parent, a shared
  view showing each reader only their own tasks, tree-mode context rows.
- **Auth.** Domain refusal, first human becomes owner, dev login only locally, link single-use and expiry, token revoke,
  bootstrap secret can mint an agent token but not a human one, the Origin check.
- **Concurrency.** Two interleaved mutations both land (use a store wrapper that fails the first conditional write).

If a test shows a bug in `shared/`, fix it there with the smallest change and list it in your report.

## Do not

- Deploy, create a Netlify site, link the folder, call the Netlify API, or set env vars. Local work only.
- Put any real email address, name or secret in the repo.
- Start a long-lived server and leave it running. If you run `netlify dev` to check the function entry, use
  `--port 8911` and stop it before you finish.

## Report back

Files written, test and typecheck results (the real output tail), anything in this spec you could not do or changed and
why, and every bug you found in `shared/`.
