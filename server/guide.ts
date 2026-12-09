// The guide an agent reads before using the API. Served as Markdown at GET /api/v1/guide.
// Keep it true: every statement here describes what server/app.ts and shared/ actually do.
import { MAX_TASK_DEPTH } from '../shared/types';
import { POSITION_LINE, envPrefixOf } from '../shared/brand';

export function guide(opts: { origin: string; appName: string }): string {
  const { appName } = opts;
  const V = envPrefixOf(appName); // HOLON_URL, HOLON_TOKEN in the examples
  const api = `${opts.origin}/api/v1`;
  return `# ${appName} API guide

${POSITION_LINE} People use it in the browser. You, an agent, use the same HTTP API the browser uses,
so anything a person can do in the app, you can do here. People and agents are both members of the workspace.

## The basics

- Base URL: \`${api}\`
- Send your API token on every request: \`Authorization: Bearer fct_...\`
- You act as the user the token belongs to (an agent such as "Claude", each with its own name), and you see exactly
  the tasks that user can see: tasks assigned to you, tasks you created, tasks shared with you by name,
  and the subtasks under any of those (unless a subtask has been made private). Everything else does not
  exist as far as the API is concerned.
- JSON in, JSON out. Send \`Content-Type: application/json\` with a body.
- Dates are \`YYYY-MM-DD\`. Times are \`HH:MM\`, 24-hour, in the workspace's time zone.
- "Today" is worked out in the workspace's time zone. To use another date, add \`today=YYYY-MM-DD\`
  to the query string or the body.
- Ids carry their type: \`t_\` task, \`v_\` view, \`p_\` property, \`o_\` option, \`tpl_\` template, \`u_\` user.

Errors look like this, with status 400, 401, 403, 404, 409, 422 or 500:

\`\`\`json
{ "error": { "code": "invalid", "message": "A task needs a title." } }
\`\`\`

The message is written for people. When something fails, pass the message on as it is.
A 404 for a task means it does not exist or you cannot see it; the API does not say which.

Set these once and the examples below can be pasted as they are:

\`\`\`sh
export ${V}_URL="${api}"
export ${V}_TOKEN="fct_..."
\`\`\`

## Start here

\`\`\`sh
curl -s "$${V}_URL/bootstrap" -H "Authorization: Bearer $${V}_TOKEN"
\`\`\`

\`GET /bootstrap\` returns everything in one call: \`me\`, \`role\`, \`workspace\`, \`users\`, \`properties\`,
\`templates\`, \`views\`, \`tasks\` (every task you can see, open and closed), \`today\` and \`server_time\`.
Read \`users\` and \`properties\` from it before you write: they give you the ids and names you will need.

Smaller reads: \`GET /me\`, \`GET /users\`, \`GET /properties\`, \`GET /views\`, \`GET /templates\`.

## What a task looks like

\`\`\`json
{
  "id": "t_k3m9x2p7q4wz",
  "parent_id": null,
  "title": "Renew the insurance policy",
  "status": "not_started",
  "due_date": "2027-01-15",
  "due_time": null,
  "assignee_id": "u_...",
  "owner_id": "u_...",
  "sharing": null,
  "props": { "p_...": "o_..." },
  "recurrence": null,
  "notes_excerpt": "Policy number is in the shared drive.",
  "comment_count": 0,
  "depth": 0,
  "path": [],
  "effective_props": { "p_...": "o_..." },
  "inherited_from": {},
  "audience": ["u_..."],
  "effective_sharing": { "mode": "private" },
  "child_count": 2,
  "open_child_count": 2
}
\`\`\`

- **Status** is one of \`not_started\`, \`in_progress\`, \`blocked\`, \`needs_review\`, \`complete\`, \`skipped\`.
  The last two are "closed".
- **Nesting.** A task can have subtasks, up to ${MAX_TASK_DEPTH} levels below a top-level task. \`parent_id\` is the parent,
  \`depth\` is how deep the task sits, and \`path\` lists its ancestors from the top down. An ancestor you cannot
  see appears in \`path\` with \`"title": null\`.
- **Properties** are the workspace's own fields (a select, a number, a date, a person and so on).
  \`props\` holds the values set on this task. \`effective_props\` is what applies to it: its own values layered
  over everything it inherits from its ancestors. \`inherited_from\` says which ancestor an inherited value
  comes from. Setting a property to \`null\` on a task means "empty here": it stops the parent's value
  flowing down. Removing the task's own value (see \`props_unset\`) lets the parent's value show again.
- **Who can see a task.** \`audience\` lists them. The person who created it and the person it is assigned to
  always can. \`sharing\` adds people: \`{"mode":"private"}\`, \`{"mode":"users","user_ids":[...]}\` or
  \`{"mode":"workspace"}\` (every person in the workspace; agents are not included by "workspace").
  \`sharing: null\` means "follow the parent"; a top-level task with \`null\` is private.
  A subtask without its own setting is seen by everyone who can see its parent.
- **Notes** are Markdown, stored apart from the task. A task carries only \`notes_excerpt\`.

## Finding tasks

\`\`\`sh
# Open tasks assigned to me, soonest first
curl -s "$${V}_URL/tasks?assignee=me&sort=due_date:asc" -H "Authorization: Bearer $${V}_TOKEN"

# Overdue, anywhere
curl -s "$${V}_URL/tasks?due=overdue" -H "Authorization: Bearer $${V}_TOKEN"

# The subtasks directly under one task
curl -s "$${V}_URL/tasks?parent=t_k3m9x2p7q4wz&include_closed=true" -H "Authorization: Bearer $${V}_TOKEN"

# Text search in titles and the start of the notes
curl -s "$${V}_URL/tasks?q=insurance" -H "Authorization: Bearer $${V}_TOKEN"
\`\`\`

\`GET /tasks\` returns \`{ "tasks": [...], "total": n }\`. Every parameter is optional:

| Parameter | Meaning |
|---|---|
| \`view\` | A view id. Applies that view's filter, its "show closed" setting and its sort. |
| \`filter\` | A filter as URL-encoded JSON (see below). |
| \`q\` | Text to find in the title or the notes excerpt. Case does not matter. |
| \`status\` | \`open\`, \`closed\`, or a comma list such as \`blocked,needs_review\`. |
| \`assignee\` | \`me\`, \`none\`, or a user id, name or email. |
| \`parent\` | A task id, for its direct subtasks. \`none\` for the top of your tree: tasks with no parent, and tasks whose parent you cannot see. |
| \`ancestor\` | A task id, for everything beneath it at any depth. |
| \`due\` | One of \`overdue\` (before today and still open), \`before_today\` (any date before today, open or closed), \`today\`, \`after_today\` (any date after today), \`tomorrow\`, \`yesterday\`, \`this_week\`, \`next_week\`, \`last_week\`, \`next_7_days\`, \`next_14_days\`, \`next_30_days\`, \`past_7_days\`, \`past_30_days\`, \`this_month\`, \`next_month\`. |
| \`include_closed\` | \`true\` to include complete and skipped tasks. |
| \`sort\` | For example \`due_date:asc,title:asc\`. Fields: \`manual\`, \`title\`, \`status\`, \`due_date\`, \`assignee\`, \`owner\`, \`created_at\`, \`updated_at\`, \`completed_at\`, or \`prop:<property id>\`. |
| \`limit\`, \`offset\` | Paging. \`limit\` defaults to 500 and stops at 5000. \`total\` counts every match. |
| \`today\` | The date to treat as today. |

Closed tasks are left out unless you ask for them with \`include_closed=true\`, with \`status\`, or with a view
or filter that names a status. With no \`sort\`, tasks come back in outline order: each task followed by its subtasks.

For anything longer than a query string is comfortable with, \`POST /tasks/query\` takes the same things as JSON:

\`\`\`sh
curl -s -X POST "$${V}_URL/tasks/query" -H "Authorization: Bearer $${V}_TOKEN" -H "Content-Type: application/json" -d '{
  "filter": { "combinator": "and", "conditions": [
    { "field": "assignee", "op": "is", "value": "@me" },
    { "combinator": "or", "conditions": [
      { "field": "due_date", "op": "within", "value": "next_7_days" },
      { "field": "status", "op": "is", "value": "blocked" }
    ] }
  ] },
  "sort": "due_date:asc",
  "limit": 100
}'
\`\`\`

The body takes \`filter\`, \`view_id\`, \`q\`, \`include_closed\`, \`sort\`, \`limit\`, \`offset\` and \`today\`.

### Filters

A filter is a group: \`{ "combinator": "and" | "or", "conditions": [ ... ] }\`. Each entry is a condition
\`{ "field", "op", "value" }\` or another group.

| Field | Kind | Operators |
|---|---|---|
| \`title\` | text | \`is\`, \`is_not\`, \`contains\`, \`not_contains\`, \`is_empty\`, \`is_not_empty\` |
| \`status\` | status | \`is\`, \`is_not\`, \`in\`, \`not_in\`. Values: a status, \`@open\` or \`@closed\` |
| \`due_date\`, \`created_at\`, \`updated_at\`, \`completed_at\` | date | \`is\`, \`is_not\`, \`before\`, \`after\`, \`on_or_before\`, \`on_or_after\`, \`within\`, \`is_empty\`, \`is_not_empty\`. Values: a date, \`@today\`, \`@tomorrow\`, \`@yesterday\`, or \`{ "offset_days": 3 }\`. \`within\` takes one of the \`due\` names above |
| \`assignee\`, \`owner\` | person | \`is\`, \`is_not\`, \`in\`, \`not_in\`, \`is_empty\`, \`is_not_empty\`. Values: a user id or \`@me\` |
| \`recurring\`, \`has_children\`, \`top_level\`, \`shared\`, \`has_notes\` | yes/no | \`is_true\`, \`is_false\` |
| \`parent\` | task | \`is\`, \`is_not\`, \`in\`, \`not_in\`, \`is_empty\`. Value: a task id |
| \`ancestor\` | task | \`is\`, \`is_not\`. Value: a task id |
| \`prop:<property id>\` | by the property's type | text and url as \`title\`; number: \`is\`, \`is_not\`, \`gt\`, \`gte\`, \`lt\`, \`lte\`; select: \`is\`, \`is_not\`, \`in\`, \`not_in\` with option ids; multi-select: \`contains\`, \`contains_all\`, \`not_contains\` with option ids; date and person as above; checkbox: \`is_true\`, \`is_false\` |

In a filter, name a property by its id (\`prop:p_...\`) and an option by its id. \`GET /properties\` lists both.
A property filter looks at the value in effect on the task, inherited values included.

## One task

\`\`\`sh
curl -s "$${V}_URL/tasks/t_k3m9x2p7q4wz" -H "Authorization: Bearer $${V}_TOKEN"
\`\`\`

Returns \`{ "task", "notes", "children", "ancestors" }\`: the task, its full notes, its direct subtasks, and the
ancestors you can see.

- \`GET /tasks/:id/notes\` returns \`{ "notes" }\`.
- \`GET /tasks/:id/events\` returns \`{ "events" }\`: the task's history and comments, oldest first.

## Creating tasks

\`\`\`sh
curl -s -X POST "$${V}_URL/tasks" -H "Authorization: Bearer $${V}_TOKEN" -H "Content-Type: application/json" -d '{
  "title": "Plan the spring launch",
  "due_date": "2027-03-01",
  "assignee_id": "@me",
  "notes": "Draft the plan, then review it with the team.",
  "children": [
    { "title": "Write the brief", "due_date": "2027-02-10" },
    { "title": "Book the review", "children": [ { "title": "Send invitations" } ] }
  ]
}'
\`\`\`

Returns 201 with \`{ "task", "tasks" }\`. Fields you can send:

- \`title\` (needed unless a template supplies one), \`status\`, \`due_date\`, \`due_time\`, \`notes\`
- \`parent_id\`, and to place it among its siblings: \`before_id\`, \`after_id\` or \`"first": true\`. It goes last otherwise.
- \`assignee_id\`: a user id, \`"@me"\`, an email address, or an exact name such as \`"Claude"\`
- \`sharing\`: as described above. In \`user_ids\` you may also give names or email addresses.
- \`props\`: \`{ "Priority": "High" }\`. Keys may be property ids or names; a select's value may be the option's
  id or its label; a person property takes what \`assignee_id\` takes.
- \`recurrence\`: see "Repeating tasks"
- \`template_id\`: start from a template's values
- \`children\`: nested tasks, created in the same call. One call creates at most 500 tasks.

A task you create is yours: you can always see it. Only you, or the workspace owner when they can see it,
can delete it, move it under a different task, or change who it is shared with. Anyone who can see a task
can do the rest: edit it, reassign it, close it, comment on it, add subtasks, and reorder it among its siblings.

## Changing a task

\`\`\`sh
# Mark it done
curl -s -X PATCH "$${V}_URL/tasks/t_k3m9x2p7q4wz" -H "Authorization: Bearer $${V}_TOKEN" -H "Content-Type: application/json" -d '{ "status": "complete" }'

# Reassign it, move the date, set one property and clear another
curl -s -X PATCH "$${V}_URL/tasks/t_k3m9x2p7q4wz" -H "Authorization: Bearer $${V}_TOKEN" -H "Content-Type: application/json" -d '{
  "assignee_id": "pat@example.test",
  "due_date": "2027-03-05",
  "props": { "Priority": "High" },
  "props_unset": ["Estimate"]
}'
\`\`\`

\`PATCH /tasks/:id\` takes any of \`title\`, \`status\`, \`due_date\`, \`due_time\`, \`assignee_id\`, \`sharing\`,
\`props\`, \`props_unset\`, \`recurrence\`, \`notes\`. Send only what changes. It returns
\`{ "task", "spawned", "next_due", "tasks", "removed" }\`.

- \`notes\` replaces the whole text. Read the notes first if you mean to add to them.
- \`props\` sets the task's own values. \`null\` means "empty here". \`props_unset\` removes the task's own value
  so that the parent's value shows through again.
- A PATCH does not move a task. Use the move call below.
- If your change means you can no longer see the task (you assigned it to someone else, say), \`task\` comes
  back \`null\` and its id is listed in \`removed\`.

Every call that changes tasks answers with \`tasks\`: every task the call created or altered that you can see,
in full. That includes tasks it changed indirectly, such as a parent whose subtask count moved. \`removed\`
lists the ids of tasks you could see before the call and cannot see now.

Other changes:

| Call | What it does |
|---|---|
| \`POST /tasks/:id/move\` | Body: \`parent_id\` (a task id, or \`null\` for the top level), and optionally \`before_id\`, \`after_id\` or \`"first": true\`. Leave \`parent_id\` out to reorder within the same parent. Moving a task under a different parent is for its creator or the workspace owner; others get a 403. |
| \`POST /tasks/:id/duplicate\` | Body, all optional: \`include_subtasks\` (default true), \`reset_status\` (default true), \`title\`. Returns 201 with the copy. The copy is yours. |
| \`DELETE /tasks/:id\` | Moves the task and its subtasks to the trash. Returns \`{ "removed" }\`. |
| \`GET /trash\` | \`{ "tasks" }\`: the top of each deleted group you may restore. |
| \`POST /tasks/:id/restore\` | Brings a trashed task and what was deleted with it back. |
| \`DELETE /tasks/:id/purge\` | Removes a trashed task for good, with its subtasks, notes and history. This cannot be undone. |
| \`POST /tasks/:id/comments\` | Body: \`{ "body": "Markdown text" }\`. Returns 201 with \`{ "event", "task" }\`. |
| \`GET /tasks/:id/calendar\` | \`{ "url" }\`: a Google Calendar link that creates an event for the task. The task needs a due date. |
| \`POST /tasks/:id/calendar\` | The same link, and records on the task that it was sent to the calendar. |

\`\`\`sh
curl -s -X POST "$${V}_URL/tasks/t_k3m9x2p7q4wz/comments" -H "Authorization: Bearer $${V}_TOKEN" -H "Content-Type: application/json" -d '{ "body": "Brief is drafted. Ready for review." }'
\`\`\`

## Repeating tasks

\`\`\`json
{ "recurrence": { "freq": "weekly", "interval": 1, "weekdays": [1, 4], "mode": "new_task", "anchor": "schedule" } }
\`\`\`

- \`freq\`: \`daily\`, \`weekly\`, \`monthly\` or \`yearly\`. \`interval\`: every N of them.
- \`weekdays\` (weekly): 0 is Sunday through 6 for Saturday. \`month_day\` (monthly): a day number, or \`"last"\`.
- \`mode\`: \`new_task\` leaves the closed task as history and creates the next one; \`reset\` reopens the same task
  with the next date.
- \`anchor\`: \`schedule\` counts from the due date and never lands in the past; \`completion\` counts from the day
  the task was closed.
- \`ends_on\`: no occurrence is created after this date.

Closing a repeating task (status \`complete\` or \`skipped\`) is what moves it on. The answer's \`next_due\` is the
next date, and \`spawned\` is the new task when the mode is \`new_task\`. Subtasks come along: reopened, with
their dates shifted by the same number of days. Send \`"recurrence": null\` to stop a task repeating.

## Properties

\`\`\`sh
curl -s -X POST "$${V}_URL/properties" -H "Authorization: Bearer $${V}_TOKEN" -H "Content-Type: application/json" -d '{
  "name": "Priority", "type": "select", "options": ["High", "Medium", "Low"]
}'
\`\`\`

- \`GET /properties\` returns \`{ "properties" }\`.
- \`POST /properties\` takes \`name\`, \`type\` (\`text\`, \`number\`, \`select\`, \`multi_select\`, \`date\`, \`checkbox\`,
  \`url\`, \`person\`), \`description\` and, for selects, \`options\` (labels, or \`{ "label", "color" }\`).
- \`PATCH /properties/:id\` changes \`name\`, \`description\`, \`position\` or \`options\`. Send the whole option list:
  an option keeps its id when you send the id back, an option without an id is new, and an option you leave
  out is removed from every task. A property cannot change type.
- \`DELETE /properties/:id\` is for the property's creator or the workspace owner. It removes the value from every task.

Properties belong to the whole workspace. Look before you add one: a property that already exists under a
slightly different name is usually the one to use.

## Views

A view is a saved filter with a layout and a sort. Views nest, and a nested view narrows its parent: it
applies its own filter on top of every ancestor's.

- \`GET /views\` returns the views you own and the ones shared with you.
- \`GET /views/:id/tasks\` returns \`{ "view", "tasks", "context" }\`: the tasks the view selects, in its order,
  and, for a view in tree mode, the ancestors shown around them for context.
- \`POST /views\` takes \`name\`, \`icon\`, \`parent_id\`, \`shared_with\` (\`"none"\`, \`"workspace"\` or a list of
  people) and \`config\`: \`{ "layout": "list" | "board" | "calendar", "filter", "sort": [{ "field", "dir" }],
  "group_by", "show_closed", "hierarchy": "tree" | "flat", "inherit_parent_filter", "visible_fields" }\`.
- \`PATCH /views/:id\`, \`POST /views/:id/duplicate\`, \`DELETE /views/:id\`. Only a view's owner can change it;
  duplicate a shared view to get your own copy.

A shared view is a shared lens, not shared tasks: each reader sees their own tasks through it, and \`@me\`
means whoever is looking.

## Templates

- \`GET /templates\` returns \`{ "templates" }\`. Pass a template's id as \`template_id\` when creating a task.
- \`POST /templates\` takes \`name\`, \`icon\`, \`kind\` (\`template\` or \`folder\`), \`parent_id\` (a folder), \`shared\`,
  \`props\` and \`defaults\` (\`title\`, \`status\`, \`assignee_id\`, \`due_in_days\`, \`recurrence\`, \`sharing\`, \`notes\`).
- \`PATCH /templates/:id\`, \`DELETE /templates/:id\`.

## Everything else

- \`PATCH /me\` with \`{ "name" }\` renames you.
- \`GET /export\` returns everything you can see as one JSON document, with full notes under \`notes\`.
- \`GET /tokens\` lists your API tokens. \`POST /tokens\` with \`{ "name" }\` makes one and answers
  \`{ "token", "api_token" }\`; \`token\` is the secret and is shown only that once. \`DELETE /tokens/:id\` revokes one.
- Agents. A workspace can have any number; \`GET /users\` lists them with \`"kind": "agent"\`. The workspace owner adds
  one with \`POST /agents\` and \`{ "name" }\`, renames one with \`PATCH /agents/:id\`, and makes it a token with
  \`POST /tokens\` and \`{ "name", "as": "<agent name or id>" }\`. Names are unique, so a task can be assigned by name.
- \`POST /samples/clear\` removes the example content the workspace started with.
- \`GET /config\` and this guide need no token.

## Habits that work well

1. Read before you write. \`GET /bootstrap\` once, then use ids from it.
2. To add to notes, fetch them, edit the text, and send the whole text back.
3. Use a comment to say what you did or to ask a question; people see comments on the task.
4. Put a subtask under the task it belongs to instead of repeating the parent's properties on it. It inherits them.
5. When a call fails, the message says why. Fix that one thing and try again.
6. Delete only what you created and mean to remove. Deleted tasks sit in the trash and can be restored; purged ones cannot.
`;
}
