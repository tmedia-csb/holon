// The app as a tool server for agents (Model Context Protocol, over HTTP).
//
// Every tool here is a thin wrapper around the public REST API, called with the caller's own API token.
// So an agent connected this way can do exactly what that token can do through the API, and nothing more.
// The wrappers add two things for an agent's benefit: answers use names instead of ids (people, properties,
// options), and they are trimmed to what is worth reading.
import { Hono } from 'hono';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPTransport } from '@hono/mcp';
import { z } from 'zod';
import type { PropertyDef, Task, TaskEvent, Template, User } from '../shared/types';
import { STATUSES } from '../shared/types';
import { slugOf } from '../shared/brand';

type Json = Record<string, unknown>;

interface Api {
  get: (path: string) => Promise<any>;
  send: (method: 'POST' | 'PATCH' | 'DELETE', path: string, body?: Json) => Promise<any>;
}

class ApiFailure extends Error {}

/** Calls the REST API on this same site with the caller's token. */
function apiFor(origin: string, authorization: string): Api {
  const call = async (method: string, path: string, body?: Json) => {
    const res = await fetch(`${origin}/api/v1${path}`, {
      method,
      headers: { Authorization: authorization, ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let json: any = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }
    if (!res.ok) throw new ApiFailure(json?.error?.message ?? `The API answered ${res.status}.`);
    return json;
  };
  return { get: (path) => call('GET', path), send: (method, path, body) => call(method, path, body ?? {}) };
}

/** Lookups for turning ids into names. */
interface Names {
  users: Map<string, User>;
  props: Map<string, PropertyDef>;
}

async function namesFor(api: Api): Promise<Names> {
  const [u, p] = await Promise.all([api.get('/users'), api.get('/properties')]);
  return {
    users: new Map((u.users as User[]).map((x) => [x.id, x])),
    props: new Map((p.properties as PropertyDef[]).map((x) => [x.id, x])),
  };
}

function readableProps(values: Record<string, unknown>, n: Names): Json {
  const out: Json = {};
  for (const [id, value] of Object.entries(values)) {
    const def = n.props.get(id);
    if (!def) continue;
    const option = (v: unknown) => def.options.find((o) => o.id === v)?.label ?? v;
    if (def.type === 'select') out[def.name] = option(value);
    else if (def.type === 'multi_select') out[def.name] = Array.isArray(value) ? value.map(option) : value;
    else if (def.type === 'person') out[def.name] = n.users.get(String(value))?.name ?? value;
    else out[def.name] = value;
  }
  return out;
}

/** One task, in the shape an agent reads: names instead of ids, and no empty fields. */
function readableTask(t: Task, n: Names): Json {
  const out: Json = { id: t.id, title: t.title, status: t.status };
  if (t.due_date) out.due = t.due_time ? `${t.due_date} ${t.due_time}` : t.due_date;
  if (t.assignee_id) out.assignee = n.users.get(t.assignee_id)?.name ?? t.assignee_id;
  out.created_by = n.users.get(t.owner_id)?.name ?? t.owner_id;
  if (t.parent_id) out.parent_id = t.parent_id;
  if (t.path.length) out.inside = t.path.map((p) => p.title ?? '(a task you cannot see)').join(' > ');
  const props = readableProps(t.effective_props, n);
  if (Object.keys(props).length) out.properties = props;
  const inherited = Object.keys(t.inherited_from).map((id) => n.props.get(id)?.name).filter(Boolean);
  if (inherited.length) out.inherited_properties = inherited;
  if (t.child_count) out.subtasks = `${t.child_count - t.open_child_count} of ${t.child_count} closed`;
  if (t.recurrence) out.repeats = t.recurrence;
  if (t.effective_sharing.mode !== 'private') out.shared = t.effective_sharing.mode === 'workspace' ? 'everyone in the workspace' : 'specific people';
  if (t.notes_excerpt) out.notes_start = t.notes_excerpt;
  if (t.comment_count) out.comments = t.comment_count;
  return out;
}

const text = (value: unknown) => ({ content: [{ type: 'text' as const, text: typeof value === 'string' ? value : JSON.stringify(value, null, 1) }] });
const failure = (e: unknown) => ({ content: [{ type: 'text' as const, text: e instanceof Error ? e.message : String(e) }], isError: true });

/** Runs a tool body and turns an API refusal into a readable tool error instead of a crash. */
const run = async (work: () => Promise<unknown>) => {
  try {
    return text(await work());
  } catch (e) {
    return failure(e);
  }
};

const STATUS = z.enum(STATUSES);
const DATE = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD.');
const PROPS = z.record(z.string(), z.any()).describe('Property name -> value. For a select, use the option\'s label. Example: {"Area": "Finance", "Labels": ["Quick win"]}');
const RECURRENCE = z
  .object({
    freq: z.enum(['daily', 'weekly', 'monthly', 'yearly']),
    interval: z.number().int().min(1).max(365).default(1),
    weekdays: z.array(z.number().int().min(0).max(6)).optional().describe('Weekly only. 0 = Sunday … 6 = Saturday.'),
    month_day: z.union([z.number().int().min(1).max(31), z.literal('last')]).optional(),
    mode: z.enum(['new_task', 'reset']).default('new_task').describe('"new_task": closing it creates a fresh copy for the next date. "reset": the same task reopens.'),
    anchor: z.enum(['schedule', 'completion']).default('schedule'),
    ends_on: DATE.optional(),
  })
  .describe('Makes the task repeat.');
const SHARING = z
  .union([
    z.object({ mode: z.literal('private') }),
    z.object({ mode: z.literal('workspace') }),
    z.object({ mode: z.literal('users'), user_ids: z.array(z.string()).describe('Names, emails or ids.') }),
  ])
  .describe('Who can see the task. Leave out to follow the parent task (a top-level task is private by default).');

type NewTask = {
  title: string; parent_id?: string; assignee?: string; due_date?: string; due_time?: string; status?: string;
  properties?: Json; notes?: string; template?: string; sharing?: Json; recurrence?: Json; subtasks?: NewTask[];
};

function buildServer(api: Api, appName: string, origin: string): McpServer {
  const server = new McpServer(
    { name: slugOf(appName), version: '1.0.0' },
    {
      instructions:
        `${appName} is a task manager. Tasks nest up to five levels; a subtask inherits its parent's properties unless it sets its own. ` +
        'Call get_context first: it lists the people, properties (with their options), views and templates you can refer to by name. ' +
        'A top-level task you create is visible only to you unless you assign or share it; a subtask is visible to whoever can see its parent. ' +
        'When you finish work on a task assigned to you, write the result in its notes or a comment and set its status to needs_review unless told otherwise.',
    },
  );

  const templateId = async (ref: string | undefined): Promise<string | undefined> => {
    if (!ref) return undefined;
    const list = (await api.get('/templates')).templates as Template[];
    const hit = list.find((t) => t.id === ref) ?? list.find((t) => t.kind === 'template' && t.name.toLowerCase() === ref.trim().toLowerCase());
    if (!hit) throw new ApiFailure(`There is no template called "${ref}". get_context lists them.`);
    return hit.id;
  };

  const toApiTask = async (t: NewTask): Promise<Json> => ({
    title: t.title,
    ...(t.parent_id ? { parent_id: t.parent_id } : {}),
    ...(t.assignee !== undefined ? { assignee_id: t.assignee } : {}),
    ...(t.due_date !== undefined ? { due_date: t.due_date } : {}),
    ...(t.due_time !== undefined ? { due_time: t.due_time } : {}),
    ...(t.status ? { status: t.status } : {}),
    ...(t.properties ? { props: t.properties } : {}),
    ...(t.notes !== undefined ? { notes: t.notes } : {}),
    ...(t.sharing ? { sharing: t.sharing } : {}),
    ...(t.recurrence ? { recurrence: t.recurrence } : {}),
    ...(t.template ? { template_id: await templateId(t.template) } : {}),
    ...(t.subtasks?.length ? { children: await Promise.all(t.subtasks.map(toApiTask)) } : {}),
  });

  server.registerTool(
    'get_context',
    {
      title: 'Get context',
      description: 'Who you are, today\'s date, and the people, properties, views and templates in the workspace. Call this first.',
      inputSchema: {},
    },
    () =>
      run(async () => {
        const b = await api.get('/bootstrap');
        const users = b.users as User[];
        const templates = b.templates as Template[];
        const byId = new Map(templates.map((t) => [t.id, t]));
        const tplPath = (t: Template): string => (t.parent_id && byId.get(t.parent_id) ? `${tplPath(byId.get(t.parent_id)!)} > ${t.name}` : t.name);
        const viewById = new Map((b.views as any[]).map((v) => [v.id, v]));
        const viewPath = (v: any): string => (v.parent_id && viewById.get(v.parent_id) ? `${viewPath(viewById.get(v.parent_id))} > ${v.name}` : v.name);
        return {
          you: { id: b.me.id, name: b.me.name, kind: b.me.kind, role: b.role },
          workspace: b.workspace.name,
          today: b.today,
          timezone: b.workspace.timezone,
          people: users.map((u) => ({ id: u.id, name: u.name, kind: u.kind })),
          statuses: STATUSES,
          properties: (b.properties as PropertyDef[]).map((p) => ({ name: p.name, type: p.type, ...(p.options.length ? { options: p.options.map((o) => o.label) } : {}), ...(p.description ? { about: p.description } : {}) })),
          views: (b.views as any[]).map((v) => ({ id: v.id, name: viewPath(v) })),
          templates: templates.filter((t) => t.kind === 'template').map((t) => ({ id: t.id, name: tplPath(t) })),
          task_count: (b.tasks as Task[]).length,
        };
      }),
  );

  server.registerTool(
    'list_tasks',
    {
      title: 'List tasks',
      description:
        'Tasks you can see, filtered. With no arguments: every open task. Closed tasks (complete, skipped) are left out unless you ask for them. ' +
        'Use assignee "me" for your own queue.',
      inputSchema: {
        assignee: z.string().optional().describe('"me", "none", or a person\'s name, email or id.'),
        status: z.string().optional().describe('"open", "closed", or one or more statuses separated by commas.'),
        due: z.enum(['overdue', 'before_today', 'today', 'after_today', 'tomorrow', 'this_week', 'next_week', 'next_7_days', 'next_14_days', 'next_30_days', 'this_month', 'next_month']).optional(),
        text: z.string().optional().describe('Words to find in the title or the start of the notes.'),
        view: z.string().optional().describe('A view id from get_context: applies that view\'s filter.'),
        inside: z.string().optional().describe('A task id: only tasks nested anywhere under it.'),
        parent: z.string().optional().describe('A task id for its direct subtasks, or "none" for top-level tasks.'),
        include_closed: z.boolean().optional(),
        sort: z.string().optional().describe('For example "due_date:asc". Default: the order of the outline.'),
        limit: z.number().int().min(1).max(500).optional().describe('Default 100.'),
      },
    },
    (a) =>
      run(async () => {
        const q = new URLSearchParams();
        if (a.assignee) q.set('assignee', a.assignee);
        if (a.status) q.set('status', a.status);
        if (a.due) q.set('due', a.due);
        if (a.text) q.set('q', a.text);
        if (a.view) q.set('view', a.view);
        if (a.inside) q.set('ancestor', a.inside);
        if (a.parent) q.set('parent', a.parent);
        if (a.include_closed) q.set('include_closed', 'true');
        if (a.sort) q.set('sort', a.sort);
        q.set('limit', String(a.limit ?? 100));
        const [r, n] = await Promise.all([api.get(`/tasks?${q.toString()}`), namesFor(api)]);
        return { total: r.total, shown: r.tasks.length, tasks: (r.tasks as Task[]).map((t) => readableTask(t, n)) };
      }),
  );

  server.registerTool(
    'get_task',
    {
      title: 'Get a task',
      description: 'One task in full: its notes, its direct subtasks, and its comments.',
      inputSchema: { id: z.string(), history: z.boolean().optional().describe('Also include the change history, not only comments.') },
    },
    (a) =>
      run(async () => {
        const [r, e, n] = await Promise.all([api.get(`/tasks/${a.id}`), api.get(`/tasks/${a.id}/events`), namesFor(api)]);
        const events = (e.events as TaskEvent[]).filter((x) => a.history || x.type === 'comment');
        return {
          ...readableTask(r.task as Task, n),
          notes_start: undefined,
          notes: r.notes || '',
          subtasks_list: (r.children as Task[]).map((t) => readableTask(t, n)),
          [a.history ? 'activity' : 'comments']: events.map((x) => ({
            by: n.users.get(x.actor_id)?.name ?? x.actor_id,
            at: x.created_at,
            ...(x.type === 'comment' ? { comment: x.body } : { did: x.type, detail: x.data }),
          })),
        };
      }),
  );

  const NEW_TASK = {
    title: z.string().min(1),
    parent_id: z.string().optional().describe('Make it a subtask of this task.'),
    assignee: z.string().optional().describe('"me", or a person\'s name, email or id.'),
    due_date: DATE.optional(),
    due_time: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/).optional().describe('24-hour HH:MM. Needs due_date.'),
    status: STATUS.optional(),
    properties: PROPS.optional(),
    notes: z.string().optional().describe('Markdown. As long as needed.'),
    template: z.string().optional().describe('A template name or id. Its property values are stamped on first; anything you pass here wins.'),
    sharing: SHARING.optional(),
    recurrence: RECURRENCE.optional(),
  };

  // A subtask's parent is the task being created, so it takes no parent_id of its own.
  const { parent_id: _parent, ...SUBTASK } = NEW_TASK;

  server.registerTool(
    'create_task',
    {
      title: 'Create a task',
      description: 'Creates a task, optionally with subtasks in the same call.',
      inputSchema: {
        ...NEW_TASK,
        subtasks: z
          .array(z.object({ ...SUBTASK, subtasks: z.array(z.object({ title: z.string().min(1), assignee: z.string().optional(), due_date: DATE.optional(), notes: z.string().optional(), properties: PROPS.optional() })).optional() }))
          .optional()
          .describe('Subtasks to create under it. Each may have its own subtasks, one more level; add deeper ones with another call.'),
      },
    },
    (a) =>
      run(async () => {
        const [r, n] = await Promise.all([api.send('POST', '/tasks', await toApiTask(a as NewTask)), namesFor(api)]);
        const made = (r.tasks as Task[]).length;
        return { created: readableTask(r.task as Task, n), ...(made > 1 ? { tasks_created: made } : {}) };
      }),
  );

  server.registerTool(
    'update_task',
    {
      title: 'Update a task',
      description:
        'Changes any field of a task. Only what you pass changes. Setting status to complete on a repeating task schedules the next one. ' +
        'Passing notes replaces the whole notes text, so read the task first if you mean to add to it.',
      inputSchema: {
        id: z.string(),
        title: z.string().min(1).optional(),
        status: STATUS.optional(),
        assignee: z.string().nullable().optional().describe('A name, email, id or "me". null removes the assignee.'),
        due_date: DATE.nullable().optional().describe('null removes the due date.'),
        due_time: z.string().nullable().optional(),
        properties: PROPS.optional().describe('Property name -> value. A null value leaves the property explicitly empty on this task.'),
        unset_properties: z.array(z.string()).optional().describe('Property names to remove from this task, so the parent\'s value shows through again.'),
        notes: z.string().optional(),
        sharing: SHARING.nullable().optional(),
        recurrence: RECURRENCE.nullable().optional().describe('null stops it repeating.'),
      },
    },
    (a) =>
      run(async () => {
        const patch: Json = {};
        if (a.title !== undefined) patch.title = a.title;
        if (a.status !== undefined) patch.status = a.status;
        if (a.assignee !== undefined) patch.assignee_id = a.assignee;
        if (a.due_date !== undefined) patch.due_date = a.due_date;
        if (a.due_time !== undefined) patch.due_time = a.due_time;
        if (a.properties !== undefined) patch.props = a.properties;
        if (a.unset_properties !== undefined) patch.props_unset = a.unset_properties;
        if (a.notes !== undefined) patch.notes = a.notes;
        if (a.sharing !== undefined) patch.sharing = a.sharing;
        if (a.recurrence !== undefined) patch.recurrence = a.recurrence;
        const [r, n] = await Promise.all([api.send('PATCH', `/tasks/${a.id}`, patch), namesFor(api)]);
        return {
          task: r.task ? readableTask(r.task as Task, n) : 'Changed. You can no longer see this task.',
          ...(r.next_due ? { next_due: r.next_due } : {}),
          ...(r.spawned ? { next_task: readableTask(r.spawned as Task, n) } : {}),
        };
      }),
  );

  server.registerTool(
    'add_comment',
    { title: 'Comment on a task', description: 'Adds a comment to a task. Use it to report what you did, ask a question, or hand something back.', inputSchema: { id: z.string(), comment: z.string().min(1) } },
    (a) =>
      run(async () => {
        await api.send('POST', `/tasks/${a.id}/comments`, { body: a.comment });
        return 'Comment added.';
      }),
  );

  server.registerTool(
    'move_task',
    {
      title: 'Move a task',
      description: 'Puts a task under a different parent, at the top level, or in a different place among its siblings.',
      inputSchema: {
        id: z.string(),
        parent_id: z.string().nullable().optional().describe('The new parent. null moves it to the top level. Leave out to keep its parent.'),
        before_id: z.string().optional().describe('Place it just before this sibling.'),
        after_id: z.string().optional().describe('Place it just after this sibling.'),
      },
    },
    (a) =>
      run(async () => {
        const body: Json = {};
        if (a.parent_id !== undefined) body.parent_id = a.parent_id;
        if (a.before_id) body.before_id = a.before_id;
        if (a.after_id) body.after_id = a.after_id;
        const [r, n] = await Promise.all([api.send('POST', `/tasks/${a.id}/move`, body), namesFor(api)]);
        return r.task ? readableTask(r.task as Task, n) : 'Moved.';
      }),
  );

  server.registerTool(
    'duplicate_task',
    {
      title: 'Duplicate a task',
      description: 'Copies a task, with its subtasks unless told otherwise. The copy is yours and starts open.',
      inputSchema: { id: z.string(), title: z.string().optional(), include_subtasks: z.boolean().optional() },
    },
    (a) =>
      run(async () => {
        const body: Json = {};
        if (a.title) body.title = a.title;
        if (a.include_subtasks !== undefined) body.include_subtasks = a.include_subtasks;
        const [r, n] = await Promise.all([api.send('POST', `/tasks/${a.id}/duplicate`, body), namesFor(api)]);
        return { copy: readableTask(r.task as Task, n), tasks_created: (r.tasks as Task[]).length };
      }),
  );

  server.registerTool(
    'delete_task',
    { title: 'Delete a task', description: 'Moves a task and its subtasks to the trash. Only the task\'s creator can. It can be restored from the trash in the app.', inputSchema: { id: z.string() } },
    (a) =>
      run(async () => {
        const r = await api.send('DELETE', `/tasks/${a.id}`);
        return `Moved ${(r.removed as string[]).length} task(s) to the trash.`;
      }),
  );

  server.registerTool(
    'calendar_link',
    { title: 'Google Calendar link', description: 'A link that opens Google Calendar with an event for this task filled in. The task needs a due date. Give the link to the person; it does not add the event by itself.', inputSchema: { id: z.string() } },
    (a) => run(async () => (await api.get(`/tasks/${a.id}/calendar`)).url),
  );

  server.registerTool(
    'api_guide',
    { title: 'API guide', description: 'The full guide to the REST API, for anything these tools do not cover (views, templates, properties, filters).', inputSchema: {} },
    () =>
      run(async () => {
        // The guide is public, so it needs the site address but no token.
        const res = await fetch(`${origin}/api/v1/guide`);
        return res.text();
      }),
  );

  return server;
}

/** The MCP endpoint, served at /mcp. Needs `Authorization: Bearer <an API token>`. */
export function createMcpApp(appName: string) {
  const app = new Hono();

  app.all('/mcp', async (c) => {
    const authorization = c.req.header('authorization') ?? '';
    const origin = new URL(c.req.url).origin;
    if (!/^Bearer\s+\S+/i.test(authorization)) {
      return c.json({ error: { code: 'unauthenticated', message: `Connect with an API token: Authorization: Bearer <token>. Make one in ${appName} under Settings, Agents and API.` } }, 401, { 'WWW-Authenticate': 'Bearer' });
    }
    const api = apiFor(origin, authorization);
    try {
      await api.get('/me');
    } catch {
      return c.json({ error: { code: 'unauthenticated', message: 'That API token is not valid. It may have been revoked.' } }, 401, { 'WWW-Authenticate': 'Bearer' });
    }
    // No sessions: each request gets its own server and transport, which suits a serverless function.
    const server = buildServer(api, appName, origin);
    const transport = new StreamableHTTPTransport();
    await server.connect(transport);
    return transport.handleRequest(c);
  });

  return app;
}
