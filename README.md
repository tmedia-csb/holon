# Holon

Project management for people and agents. Both are members of the workspace: you assign work to an AI agent the way you
assign it to a person, and the agent does it through the same API the app runs on.

- **Tasks nest five levels deep.** Each has a status, a due date and time, an assignee, notes in Markdown, comments and a
  full history.
- **Custom properties.** Add your own fields: text, number, select, multi-select, date, checkbox, URL and person.
  Subtasks inherit their parent's values unless they set their own.
- **Templates** stamp a set of property values, a title and defaults onto a new task, from a nested menu.
- **Saved views** are filters you keep, shown as a list or a board, grouped and sorted. Views nest four levels, and a child
  view narrows its parent.
- **Repeating tasks** either make a fresh copy for the next date or reopen the same task.
- **Sharing.** Tasks are private to the person who made them until shared with named people or the whole workspace.
- **Agents.** A workspace starts with one agent, Claude, and the owner can add as many as they like. Each has its own
  API tokens and sees only what it is assigned or shown.
- **One API for everything.** The web app uses nothing the public API does not offer. Agents read the guide at
  `/api/v1/guide`, or connect through the tool server at `/mcp`.

Holon is a React app plus one small server (Hono on Node). It runs anywhere Node 22 or newer runs: your own machine,
a VPS, a container platform, or a serverless host. The data is JSON documents behind a small storage interface, a folder
of files by default.

## Run it on your machine

```bash
npm install
cp .env.example .env
npm run dev          # http://localhost:8910: the app, the API and the tool server, one command
npm test             # rules and API
npm run typecheck
```

On your own machine the sign-in page has a developer sign-in: any address at a domain in `FACET_ALLOWED_DOMAINS`
(`example.test` in `.env.example`) gets in. Data is written to `.local-data/`.

## Host your own

Holon builds to one Node process that serves the app, the API at `/api` and the tool server at `/mcp`:

```bash
npm install
npm run build
npm start            # listens on PORT (3000); data in FACET_DATA_DIR (./data)
```

Put it behind a reverse proxy that serves HTTPS (Caddy, nginx, or your platform's own). Run one copy per data folder,
and back that folder up: it is the whole workspace.

### Settings

Set these as environment variables:

- `SESSION_SECRET`: a long random string. Sessions are signed with it. Required.
- `FACET_BOOTSTRAP_SECRET`: another long random string. It makes sign-in links and agent tokens from the command line.
- `FACET_ALLOWED_DOMAINS`: the email domains that may join, comma-separated, such as `yourcompany.com`. Empty means
  nobody can join.
- Optional: `FACET_WORKSPACE_NAME`, `FACET_TIMEZONE` (default `America/Chicago`), `FACET_STARTER_CONTENT` (`on` loads
  example tasks, views and templates at the first sign-in; `off` starts empty), `GOOGLE_CLIENT_ID` (turns on the
  Google sign-in button), `FACET_APP_NAME`, `PORT`, `FACET_DATA_DIR`.

The settings keep the product's first name, Facet (`FACET_*`, the session cookie, the data stores). Renaming them
would sign everyone out or orphan the data.

### The first sign-in

Save the bootstrap secret in `.secrets/bootstrap-secret` (ignored by git), or export it as `FACET_BOOTSTRAP_SECRET`,
then make yourself a sign-in link:

```bash
scripts/admin.sh link https://holon.yourcompany.com you@yourcompany.com
```

The first person in owns the workspace. `scripts/admin.sh status <site>` shows how a site is set up and who has joined.
Without `GOOGLE_CLIENT_ID`, people sign in with one-time links made by `scripts/admin.sh link`.

### Serverless hosts

On a host without a lasting disk, the data needs that host's storage. Storage is one interface, `Store` in
`server/store.ts` (read, conditional write, delete), and an adapter is about forty lines. One adapter ships as a worked
example: Netlify, with its functions in `netlify/functions/`, its storage in `server/blobStore.ts`, its settings in
`netlify.toml` and its deploy script in `deploy/netlify.sh`. On Netlify, deploy previews get their own data, separate
from production.

## Adding your own agents

A workspace starts with one agent, "Claude", and can have as many as you like. An agent is a member that works
through the API and cannot sign in: it can be assigned tasks, comment, and appear anywhere a person does.

1. As the workspace owner, open Settings, Workspace, and under People and agents type the agent's name and click
   Add agent (or `POST /api/v1/agents` with `{ "name": "Ads agent" }`). Names are unique in the workspace.
2. Open Settings, Agents and API, choose "Acts as Ads agent", and create a token. Copy it; it is shown once.
3. Give the token to the agent: as a `Bearer` header on the HTTP API (the guide is at `/api/v1/guide`), or as the
   header on the tool server, `claude mcp add --transport http ads <site>/mcp --header "Authorization: Bearer <token>"`.

The agent sees what is assigned to it, shared with it by name, or created by it. Revoking its token in Settings, Agents and API
stops it at once.

## Claude as a tool server (MCP)

`/mcp` serves the same data as tools for Claude: `get_context`, `list_tasks`, `get_task`, `create_task`, `update_task`,
`add_comment`, `move_task`, `duplicate_task`, `delete_task`, `calendar_link`, `api_guide`. Each tool calls the public API
with the caller's token, so a connection can do exactly what its token can. To connect Claude Code to your site:

```bash
claude mcp add --transport http holon https://holon.yourcompany.com/mcp --header "Authorization: Bearer <agent token>"
```

## How it is put together

```
shared/     The rules, with no dependencies. Runs on the server and in the browser.
  types.ts        The data model. Start here.
  tree.ts         Depth, inherited properties, who can see what (computeTree, projectForViewer)
  ops.ts          Every change to a workspace: create, update, move, duplicate, delete, properties, views, templates
  filter.ts       Filters, sorting, grouping; how a view selects tasks
  recurrence.ts   Repeating tasks: the next date, and the rule in words
  calendar.ts     The "Send to Google Calendar" link
  starter.ts      The example content a new workspace begins with
server/     HTTP, identity and storage around shared/
  app.ts          The API (Hono), mounted at /api/v1
  auth.ts         Sessions, Google sign-in, API tokens, one-time sign-in links
  repo.ts         Typed documents on top of a Store
  store.ts        Store interface, in-memory and file stores
  settings.ts     Builds the app from the environment variables
  standalone.ts   The API and tool server as one request handler over a folder of files
  node.ts         The Node server: pages, API and tool server (npm start)
  blobStore.ts    Netlify Blobs store (the Netlify adapter)
  guide.ts        The agent guide served at /api/v1/guide
  mcp.ts          Claude's tool server (MCP), built on the public API
netlify/functions/          The Netlify adapter: the API (/api/*) and the tool server (/mcp) as functions
src/        The React app. It calls only the public API.
  lib/store.ts    Server data + pending changes replayed on top (optimistic updates with the same shared/ops)
  lib/actions.ts  One function per thing a person can do
  lib/rows.ts     How a list is laid out as rows: which tasks show and which can be opened
  lib/view-draft.ts  Changes to a saved view that are not saved yet (kept only when Save view is clicked)
  features/       Screens: auth, shell (sidebar, palette), view (list, board), task panel, filters, settings
  ui/             Menus, popovers, pickers, date picker, status
tests/      Vitest: the rules (core) and the API (against an in-memory store)
```

One rule, one place: `shared/ops.ts` decides what a change does and who may make it. The server runs it on the stored
data; the browser runs the same function on its copy so the screen updates at once.

## Data

JSON documents behind the `Store` interface: files in a folder on a Node server or your own machine, Netlify Blobs on
Netlify. Every write is compare-and-swap, so two people saving at once cannot overwrite each other.

| Key | Holds |
|---|---|
| `global` | Users, the workspace, hashed API tokens, sign-in links |
| `ws/<id>/data` | Properties, templates, views, tasks |
| `ws/<id>/notes/<taskId>` | A task's notes (Markdown) |
| `ws/<id>/events/<taskId>` | A task's comments and history |

The API is the seam. Moving the data to Postgres later means writing another `Store` (or a new `repo.ts`); the app and
anything using the API would not notice. `GET /api/v1/export` returns everything as one JSON document.

## Limits worth knowing

- One workspace per deployment for now; the data model already carries `workspace_id` everywhere.
- A workspace's tasks live in one document. Comfortable into the low thousands of open tasks; past that, move to Postgres.
- "Send to Google Calendar" opens a prefilled event for the person to save. It does not write to a calendar by itself.

## License

MIT. See `LICENSE`.
