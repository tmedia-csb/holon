// The example content a new workspace starts with: a few properties, a nested template menu,
// a tree of views, and enough tasks to show how the pieces fit. Everything here is marked `sample`
// and comes off with one click (Settings → Workspace → Remove example content).
import type { Condition, FilterGroup, ID, PropertyDef, WorkspaceData } from './types';
import type { CreateTaskInput, Effects, OpContext } from './ops';
import { createProperty, createTask, createTemplate, createView } from './ops';
import { addDays, endOfMonth, startOfWeek } from './dates';
import { propField } from './filter';

const and = (...conditions: (Condition | FilterGroup)[]): FilterGroup => ({ combinator: 'and', conditions });
const or = (...conditions: (Condition | FilterGroup)[]): FilterGroup => ({ combinator: 'or', conditions });

function personalViews(data: WorkspaceData, ctx: OpContext) {
  createView(data, ctx, {
    name: 'Today', icon: '☀️', sample: true,
    config: {
      filter: or({ field: 'due_date', op: 'within', value: 'overdue' }, { field: 'due_date', op: 'within', value: 'today' }),
      hierarchy: 'flat', sort: [{ field: 'due_date', dir: 'asc' }], visible_fields: ['assignee', 'due_date'],
    },
  });
  createView(data, ctx, {
    name: 'This week', icon: '🗓️', sample: true,
    config: {
      filter: or({ field: 'due_date', op: 'within', value: 'overdue' }, { field: 'due_date', op: 'within', value: 'this_week' }),
      hierarchy: 'flat', group_by: 'due_date', sort: [{ field: 'due_date', dir: 'asc' }], visible_fields: ['assignee', 'due_date'],
    },
  });
  createView(data, ctx, {
    name: 'Assigned to me', icon: '👤', sample: true,
    config: {
      filter: and({ field: 'assignee', op: 'is', value: '@me' }),
      hierarchy: 'flat', group_by: 'status', sort: [{ field: 'due_date', dir: 'asc' }], visible_fields: ['due_date'],
    },
  });
}

export function seedMember(data: WorkspaceData, ctx: OpContext, fx: Effects): void {
  void fx;
  if (data.views.some((v) => v.owner_id === ctx.actor.id)) return;
  personalViews(data, ctx);
}

export function seedOwner(data: WorkspaceData, ctx: OpContext, fx: Effects, opts: { claudeId: ID | null }): void {
  // Seeds once. Tasks an agent made through the API before anyone signed in do not count as "already set up".
  if (data.properties.length > 0 || data.views.some((v) => v.sample)) {
    seedMember(data, ctx, fx);
    return;
  }
  const claude = opts.claudeId;
  const today = ctx.today;
  const day = (n: number) => addDays(today, n);
  const friday = addDays(startOfWeek(today, 0), 5) >= today ? addDays(startOfWeek(today, 0), 5) : addDays(startOfWeek(today, 0), 12);

  // ---- properties
  const area = createProperty(data, ctx, {
    name: 'Area', type: 'select', description: 'Which part of the business a task belongs to.',
    options: [
      { label: 'Operations', color: 'blue' }, { label: 'Finance', color: 'green' }, { label: 'Marketing', color: 'pink' },
      { label: 'Product', color: 'purple' }, { label: 'Sales', color: 'orange' }, { label: 'Personal', color: 'gray' },
    ],
  });
  const priority = createProperty(data, ctx, {
    name: 'Priority', type: 'select',
    options: [{ label: 'High', color: 'red' }, { label: 'Medium', color: 'amber' }, { label: 'Low', color: 'gray' }],
  });
  const effort = createProperty(data, ctx, {
    name: 'Effort', type: 'select', description: 'A rough size, for planning a day.',
    options: [{ label: 'Quick', color: 'teal' }, { label: 'Half day', color: 'blue' }, { label: 'Deep work', color: 'indigo' }],
  });
  const labels = createProperty(data, ctx, {
    name: 'Labels', type: 'multi_select',
    options: [
      { label: 'Waiting on someone', color: 'amber' }, { label: 'Decision needed', color: 'red' },
      { label: 'Quick win', color: 'green' }, { label: 'Idea', color: 'purple' },
    ],
  });
  const link = createProperty(data, ctx, { name: 'Link', type: 'url', description: 'The one document or page this task is about.' });
  const reviewer = createProperty(data, ctx, { name: 'Reviewer', type: 'person', description: 'Who checks the work before it counts as done.' });

  const opt = (def: PropertyDef, label: string): ID => def.options.find((o) => o.label === label)!.id;
  const A = (label: string) => ({ field: propField(area.id), op: 'is' as const, value: opt(area, label) });

  // ---- templates: a nested menu
  const ops = createTemplate(data, ctx, { name: 'Operations', kind: 'folder', icon: '⚙️', shared: true, sample: true });
  createTemplate(data, ctx, {
    name: 'Weekly review', parent_id: ops.id, shared: true, sample: true,
    props: { [area.id]: 'Operations', [effort.id]: 'Half day' },
    defaults: { title: 'Weekly review', recurrence: { freq: 'weekly', interval: 1, weekdays: [5], mode: 'reset', anchor: 'schedule' } },
  });
  createTemplate(data, ctx, {
    name: 'Supplier follow-up', parent_id: ops.id, shared: true, sample: true,
    props: { [area.id]: 'Operations', [labels.id]: ['Waiting on someone'] },
    defaults: { due_in_days: 3 },
  });
  const fin = createTemplate(data, ctx, { name: 'Finance', kind: 'folder', icon: '💵', shared: true, sample: true });
  createTemplate(data, ctx, {
    name: 'Bill to pay', parent_id: fin.id, shared: true, sample: true,
    props: { [area.id]: 'Finance', [priority.id]: 'High', [effort.id]: 'Quick' },
    defaults: { due_in_days: 5 },
  });
  const reports = createTemplate(data, ctx, { name: 'Reports', kind: 'folder', parent_id: fin.id, shared: true, sample: true });
  createTemplate(data, ctx, {
    name: 'Monthly cash report', parent_id: reports.id, shared: true, sample: true,
    props: { [area.id]: 'Finance', [effort.id]: 'Half day' },
    defaults: { recurrence: { freq: 'monthly', interval: 1, month_day: 5, mode: 'new_task', anchor: 'schedule' } },
  });
  const mkt = createTemplate(data, ctx, { name: 'Marketing', kind: 'folder', icon: '📣', shared: true, sample: true });
  createTemplate(data, ctx, {
    name: 'Content piece', parent_id: mkt.id, shared: true, sample: true,
    props: { [area.id]: 'Marketing', [effort.id]: 'Half day' },
  });
  createTemplate(data, ctx, {
    name: 'Quick win', icon: '⚡', shared: true, sample: true,
    props: { [labels.id]: ['Quick win'], [effort.id]: 'Quick', [priority.id]: 'Low' },
  });
  if (claude) {
    createTemplate(data, ctx, {
      name: 'Hand to Claude', icon: '🤖', shared: true, sample: true,
      props: { [reviewer.id]: ctx.actor.id },
      defaults: {
        assignee_id: claude,
        notes: '## What I need\n\n\n## What done looks like\n\n\n## Where to look\n\n',
      },
    });
  }

  // ---- views: a tree, each nested view narrowing the one above it
  personalViews(data, ctx);
  if (claude) {
    const queue = createView(data, ctx, {
      name: "Claude's queue", icon: '🤖', sample: true,
      config: {
        filter: and({ field: 'assignee', op: 'is', value: claude }),
        hierarchy: 'flat', group_by: 'status', visible_fields: ['due_date', propField(area.id)],
      },
    });
    createView(data, ctx, {
      name: 'Needs my review', icon: '👀', parent_id: queue.id, sample: true,
      config: { filter: and({ field: 'status', op: 'is', value: 'needs_review' }), hierarchy: 'flat', visible_fields: ['due_date', propField(area.id)] },
    });
  }
  const areas = createView(data, ctx, {
    name: 'Areas', icon: '🗂️', sample: true,
    config: { layout: 'board', group_by: propField(area.id), hierarchy: 'flat', filter: and({ field: 'top_level', op: 'is_true' }), visible_fields: ['assignee', 'due_date', propField(priority.id)] },
  });
  const finance = createView(data, ctx, {
    name: 'Finance', icon: '💵', parent_id: areas.id, sample: true,
    config: { filter: and(A('Finance')), inherit_parent_filter: false, visible_fields: ['assignee', 'due_date', propField(priority.id)] },
  });
  const financeMonth = createView(data, ctx, {
    name: 'Due this month', parent_id: finance.id, sample: true,
    config: { filter: and({ field: 'due_date', op: 'within', value: 'this_month' }), hierarchy: 'flat', sort: [{ field: 'due_date', dir: 'asc' }], visible_fields: ['assignee', 'due_date'] },
  });
  createView(data, ctx, {
    name: 'High priority', parent_id: financeMonth.id, sample: true,
    config: { filter: and({ field: propField(priority.id), op: 'is', value: opt(priority, 'High') }), hierarchy: 'flat', sort: [{ field: 'due_date', dir: 'asc' }], visible_fields: ['assignee', 'due_date'] },
  });
  createView(data, ctx, {
    name: 'Marketing', icon: '📣', parent_id: areas.id, sample: true,
    config: { filter: and(A('Marketing')), inherit_parent_filter: false, visible_fields: ['assignee', 'due_date'] },
  });
  createView(data, ctx, {
    name: 'Operations', icon: '⚙️', parent_id: areas.id, sample: true,
    config: { filter: and(A('Operations')), inherit_parent_filter: false, visible_fields: ['assignee', 'due_date', propField(labels.id)] },
  });
  createView(data, ctx, {
    name: 'Repeating', icon: '🔁', sample: true,
    config: { filter: and({ field: 'recurring', op: 'is_true' }), hierarchy: 'flat', sort: [{ field: 'due_date', dir: 'asc' }], visible_fields: ['assignee', 'due_date'] },
  });
  createView(data, ctx, {
    name: 'Done this week', icon: '✅', sample: true,
    config: {
      filter: and({ field: 'status', op: 'is', value: 'complete' }, { field: 'completed_at', op: 'within', value: 'past_7_days' }),
      hierarchy: 'flat', show_closed: true, sort: [{ field: 'completed_at', dir: 'desc' }], visible_fields: ['assignee', 'completed_at'],
    },
  });

  // ---- tasks
  const t = (input: CreateTaskInput): CreateTaskInput => ({ ...input, sample: true, children: input.children?.map(t) });
  const add = (input: CreateTaskInput) => createTask(data, ctx, fx, t(input));

  add({
    title: 'Spring product launch',
    due_date: day(24),
    sharing: { mode: 'workspace' },
    props: { [area.id]: 'Product', [priority.id]: 'High', [link.id]: 'https://example.com/launch-plan' },
    notes:
      '## Goal\n\nShip the spring line with packaging, a launch page and a three-email sequence ready on the same day.\n\n' +
      '## Links\n\n- [Launch plan](https://example.com/launch-plan)\n- [Packaging files](https://example.com/packaging)\n- [Retailer list](https://example.com/retailers)\n\n' +
      '## Notes\n\nEverything nested under this task inherits **Area: Product** and **Priority: High** unless it sets its own. ' +
      'Open "Launch page" to see a subtask that overrides the area.\n',
    children: [
      {
        title: 'Finalize packaging', due_date: day(3), props: { [effort.id]: 'Half day' },
        children: [
          { title: 'Approve the dieline proof', due_date: day(0), assignee_id: '@me', props: { [labels.id]: ['Decision needed'] } },
          { title: 'Order the sample run', due_date: day(2), props: { [labels.id]: ['Waiting on someone'] } },
        ],
      },
      {
        title: 'Launch page', due_date: day(10), props: { [area.id]: 'Marketing' },
        notes: 'This subtask sets its own **Area: Marketing**, so it and everything under it show up in the Marketing view while the rest of the launch stays in Product.',
        children: [
          { title: 'Draft the page copy', status: 'needs_review', assignee_id: claude ?? undefined, due_date: day(1), props: { [reviewer.id]: '@me' } },
          {
            title: 'Product photos', due_date: day(5),
            children: [
              {
                title: 'Shot list',
                children: [
                  { title: 'Hero shot', children: [{ title: 'Retouch and export', props: { [effort.id]: 'Quick' } }] },
                  { title: 'Detail shots' },
                ],
              },
            ],
          },
          { title: 'Publish', due_date: day(10) },
        ],
      },
      {
        title: 'Launch email sequence', status: 'in_progress', assignee_id: claude ?? undefined, due_date: day(8), props: { [area.id]: 'Marketing', [reviewer.id]: '@me' },
        children: [
          { title: 'Email 1: the announcement', status: 'needs_review', assignee_id: claude ?? undefined },
          { title: 'Email 2: the story behind it', assignee_id: claude ?? undefined },
          { title: 'Email 3: last call', assignee_id: claude ?? undefined },
        ],
      },
      { title: 'Price list for retailers', assignee_id: '@me', due_date: day(7), props: { [area.id]: 'Sales', [effort.id]: 'Half day' } },
    ],
  });

  add({
    title: 'Month-end close',
    due_date: endOfMonth(today),
    props: { [area.id]: 'Finance', [priority.id]: 'High' },
    recurrence: { freq: 'monthly', interval: 1, month_day: 'last', mode: 'new_task', anchor: 'schedule' },
    notes: 'Repeats on the last day of every month. Closing it leaves this one as the record and creates next month\'s copy, subtasks included.',
    children: [
      { title: 'Reconcile the bank accounts', props: { [effort.id]: 'Half day' } },
      { title: 'Review open invoices' },
      { title: 'Send the P&L summary', assignee_id: claude ?? undefined, props: { [reviewer.id]: '@me' } },
    ],
  });

  add({
    title: 'Weekly review',
    due_date: friday,
    assignee_id: '@me',
    props: { [area.id]: 'Operations', [effort.id]: 'Half day' },
    recurrence: { freq: 'weekly', interval: 1, weekdays: [5], mode: 'reset', anchor: 'schedule' },
    notes: 'Repeats every Friday and resets: closing it reopens this same task, with its subtasks, for the following Friday.',
    children: [{ title: 'Clear the inbox' }, { title: 'Go through every open task' }, { title: 'Pick next week\'s top three' }],
  });

  add({ title: 'Pay the quarterly sales tax', due_date: day(-1), assignee_id: '@me', props: { [area.id]: 'Finance', [priority.id]: 'High', [effort.id]: 'Quick' } });
  add({ title: 'Call the insurance broker about the renewal', due_date: day(0), assignee_id: '@me', props: { [area.id]: 'Operations', [labels.id]: ['Waiting on someone'] } });

  if (claude) {
    add({
      title: 'Summarize last week\'s sales by channel',
      status: 'needs_review', assignee_id: claude, due_date: day(0),
      props: { [area.id]: 'Sales', [reviewer.id]: '@me' },
      notes:
        '## What I need\n\nOne paragraph per channel: units, revenue, and anything that moved more than 10% against the week before.\n\n' +
        '## What done looks like\n\nA summary pasted below, status set to **Needs review**.\n\n' +
        '## Where to look\n\n- [Sales dashboard](https://example.com/sales)\n',
    });
    add({
      title: 'Draft follow-up emails to the three suppliers who have not replied',
      assignee_id: claude, due_date: day(2),
      props: { [area.id]: 'Operations', [labels.id]: ['Waiting on someone'], [reviewer.id]: '@me' },
      notes: '## What I need\n\nA short, polite nudge to each supplier, in my voice. Drafts only: I send them.\n',
    });
  }

  add({
    title: 'Ideas',
    props: { [labels.id]: ['Idea'], [priority.id]: 'Low' },
    children: [
      { title: 'A referral offer for repeat customers' },
      { title: 'Bundle the two best sellers for the holidays', props: { [area.id]: 'Sales' } },
      { title: 'Short how-to videos for the product page', props: { [area.id]: 'Marketing' } },
    ],
  });

  add({ title: 'Book the dentist appointments', due_date: day(4), assignee_id: '@me', props: { [area.id]: 'Personal', [effort.id]: 'Quick', [labels.id]: ['Quick win'] } });
  add({ title: 'Renew the car registration', due_date: day(12), assignee_id: '@me', props: { [area.id]: 'Personal' } });
  add({ title: 'Send last month\'s invoices', status: 'complete', assignee_id: '@me', due_date: day(-2), props: { [area.id]: 'Finance' } });
}
