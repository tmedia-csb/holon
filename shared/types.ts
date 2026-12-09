// The data model. Everything the server stores and the API returns is described here.
// This file has no runtime dependencies so the server and the browser share it.

export type ID = string;
/** Calendar date, 'YYYY-MM-DD'. Carries no time zone. */
export type ISODate = string;
/** Instant in UTC, ISO 8601. */
export type ISODateTime = string;

// ---------------------------------------------------------------- limits

/** A task can be nested five times below a top-level task (depth 0 through 5). */
export const MAX_TASK_DEPTH = 5;
/** A view can be nested four times below a top-level view (depth 0 through 4). */
export const MAX_VIEW_DEPTH = 4;
/** Template folders nest like views. */
export const MAX_TEMPLATE_DEPTH = 4;

export const MAX_TITLE = 500;
export const MAX_NOTES = 400_000;
export const NOTES_EXCERPT = 400;

// ---------------------------------------------------------------- status

export const STATUSES = ['not_started', 'in_progress', 'blocked', 'needs_review', 'complete', 'skipped'] as const;
export type Status = (typeof STATUSES)[number];

export const STATUS_LABEL: Record<Status, string> = {
  not_started: 'Not started',
  in_progress: 'In progress',
  blocked: 'Blocked',
  needs_review: 'Needs review',
  complete: 'Closed',
  skipped: 'Skipped',
};

export const CLOSED_STATUSES: readonly Status[] = ['complete', 'skipped'];
export const isClosed = (s: Status) => s === 'complete' || s === 'skipped';

// ---------------------------------------------------------------- people

export interface User {
  id: ID;
  /** Null for agents. */
  email: string | null;
  name: string;
  avatar_url: string | null;
  /** 'agent' is a non-human assignee such as Claude. It signs in with an API token only. */
  kind: 'human' | 'agent';
  created_at: ISODateTime;
}

export type Role = 'owner' | 'member';

export interface Member {
  user_id: ID;
  role: Role;
  joined_at: ISODateTime;
}

export interface Workspace {
  id: ID;
  name: string;
  /** Google Workspace domains whose verified accounts may sign in and join. */
  allowed_domains: string[];
  /** IANA zone used for "today" when a caller does not say. */
  timezone: string;
  /** 0 = Sunday, 1 = Monday. */
  week_starts_on: 0 | 1;
  members: Member[];
  created_at: ISODateTime;
}

// ---------------------------------------------------------------- properties (the metadata)

export const PROP_TYPES = ['text', 'number', 'select', 'multi_select', 'date', 'checkbox', 'url', 'person'] as const;
export type PropType = (typeof PROP_TYPES)[number];

export const OPTION_COLORS = ['gray', 'brown', 'orange', 'amber', 'green', 'teal', 'blue', 'indigo', 'purple', 'pink', 'red'] as const;
export type OptionColor = (typeof OPTION_COLORS)[number];

export interface PropOption {
  id: ID;
  label: string;
  color: OptionColor;
}

export interface PropertyDef {
  id: ID;
  name: string;
  type: PropType;
  /** select and multi_select only. */
  options: PropOption[];
  description: string;
  position: number;
  created_by: ID;
  created_at: ISODateTime;
}

/**
 * text, url: string · number: number · select: option id · multi_select: option ids ·
 * date: 'YYYY-MM-DD' · checkbox: boolean · person: user id.
 * null as a task's OWN value means "explicitly empty here": it stops a parent's value flowing down.
 */
export type PropValue = string | number | boolean | string[] | null;
export type PropValues = Record<ID, PropValue>;

// ---------------------------------------------------------------- recurrence

export interface Recurrence {
  freq: 'daily' | 'weekly' | 'monthly' | 'yearly';
  /** Every N days / weeks / months / years. */
  interval: number;
  /** Weekly only. 0 = Sunday … 6 = Saturday. Empty means the due date's own weekday. */
  weekdays?: number[];
  /** Monthly only. A day number, or 'last'. Absent means the due date's own day. */
  month_day?: number | 'last' | null;
  /**
   * What happens when the task is closed.
   * 'new_task': it stays closed as history and a fresh copy is created for the next date.
   * 'reset': the same task reopens with the next date.
   */
  mode: 'new_task' | 'reset';
  /** Count the next date from the scheduled due date, or from the day it was closed. */
  anchor: 'schedule' | 'completion';
  /** No occurrence is created after this date. */
  ends_on?: ISODate | null;
}

// ---------------------------------------------------------------- sharing

export type Sharing =
  | { mode: 'private' }
  | { mode: 'users'; user_ids: ID[] }
  | { mode: 'workspace' };

// ---------------------------------------------------------------- tasks

export interface StoredTask {
  id: ID;
  workspace_id: ID;
  parent_id: ID | null;
  /** Order among siblings, ascending. */
  position: number;
  title: string;
  status: Status;
  due_date: ISODate | null;
  /** 'HH:MM', 24-hour, in the workspace time zone. Only meaningful with due_date. */
  due_time: string | null;
  assignee_id: ID | null;
  /** Whoever created it. */
  owner_id: ID;
  /** null = follow the parent. A top-level task with null is private. */
  sharing: Sharing | null;
  /** This task's OWN property values only. Inherited ones are computed. */
  props: PropValues;
  recurrence: Recurrence | null;
  /** Shared by every occurrence of one recurring task. */
  series_id: ID | null;
  /** 1 for the first occurrence, 2 for the second … */
  occurrence: number;
  template_id: ID | null;
  /** The notes live in their own record; this is the first few hundred characters, as plain text. */
  notes_excerpt: string;
  notes_length: number;
  comment_count: number;
  created_at: ISODateTime;
  updated_at: ISODateTime;
  completed_at: ISODateTime | null;
  calendar_sent_at: ISODateTime | null;
  /** True for the example content created on first sign-in. */
  sample: boolean;
  deleted_at: ISODateTime | null;
}

/** Sent with a task whose parent the viewer cannot see, so inherited values still resolve. */
export interface HiddenParentContext {
  base_props: PropValues;
  base_sources: Record<ID, ID>;
  base_audience: ID[];
  base_sharing: Sharing;
  base_sharing_from: ID | null;
  base_depth: number;
  base_path: PathEntry[];
}

export interface PathEntry {
  id: ID;
  /** null when the viewer cannot see that ancestor. */
  title: string | null;
}

export type TaskInput = StoredTask & { ctx?: HiddenParentContext };

export interface TaskComputed {
  depth: number;
  /** Own values layered over everything inherited from ancestors. Never contains null. */
  effective_props: PropValues;
  /** Property id -> the ancestor task whose value is in effect. Absent when the value is the task's own. */
  inherited_from: Record<ID, ID>;
  /** Everyone who can see the task. */
  audience: ID[];
  effective_sharing: Sharing;
  /** The ancestor whose sharing setting is in effect. null when it is the task's own, or the default. */
  sharing_from: ID | null;
  /** Ancestors, top-level first, ending with the parent. */
  path: PathEntry[];
  child_count: number;
  open_child_count: number;
}

export type Task = TaskInput & TaskComputed;

// ---------------------------------------------------------------- activity

export type EventType =
  | 'comment' | 'created' | 'status' | 'assigned' | 'due' | 'moved' | 'recurred'
  | 'shared' | 'props' | 'duplicated' | 'calendar' | 'renamed' | 'notes' | 'deleted' | 'restored';

export interface TaskEvent {
  id: ID;
  task_id: ID;
  actor_id: ID;
  type: EventType;
  /** Markdown, for comments. */
  body: string;
  data: Record<string, unknown>;
  created_at: ISODateTime;
}

// ---------------------------------------------------------------- filters, views

/**
 * Built-in fields, or `prop:<property id>` for a custom property.
 */
export type FieldRef =
  | 'title' | 'status' | 'due_date' | 'assignee' | 'owner'
  | 'created_at' | 'updated_at' | 'completed_at'
  | 'recurring' | 'has_children' | 'top_level' | 'shared' | 'has_notes'
  | 'parent' | 'ancestor'
  | `prop:${string}`;

export type FilterOp =
  | 'is' | 'is_not' | 'in' | 'not_in'
  | 'contains' | 'not_contains' | 'contains_all'
  | 'is_empty' | 'is_not_empty'
  | 'before' | 'after' | 'on_or_before' | 'on_or_after' | 'within'
  | 'gt' | 'gte' | 'lt' | 'lte'
  | 'is_true' | 'is_false';

export const DATE_PRESETS = [
  'overdue', 'before_today', 'today', 'after_today', 'tomorrow', 'yesterday', 'this_week', 'next_week', 'last_week',
  'next_7_days', 'next_14_days', 'next_30_days', 'past_7_days', 'past_30_days', 'this_month', 'next_month',
] as const;
export type DatePreset = (typeof DATE_PRESETS)[number];

export interface Condition {
  field: FieldRef;
  op: FilterOp;
  /**
   * Tokens: '@me' for person fields; '@today', '@tomorrow', '@yesterday' or { offset_days: n } for dates;
   * '@open' and '@closed' for status. `within` takes a DatePreset.
   */
  value?: unknown;
}

export interface FilterGroup {
  combinator: 'and' | 'or';
  conditions: (Condition | FilterGroup)[];
}

export const isGroup = (c: Condition | FilterGroup): c is FilterGroup => (c as FilterGroup).combinator !== undefined;
export const EMPTY_FILTER: FilterGroup = { combinator: 'and', conditions: [] };

export interface SortRule {
  /** 'manual' keeps each task's own position among its siblings. */
  field: FieldRef | 'manual';
  dir: 'asc' | 'desc';
}

export type Layout = 'list' | 'board' | 'calendar';

export interface ViewConfig {
  layout: Layout;
  filter: FilterGroup;
  /** A nested view also applies every ancestor view's filter, so it narrows its parent. */
  inherit_parent_filter: boolean;
  group_by: FieldRef | null;
  sort: SortRule[];
  /** Include complete and skipped tasks. */
  show_closed: boolean;
  /** 'tree' shows matches in place, with their ancestors for context. 'flat' lists matches alone. */
  hierarchy: 'tree' | 'flat';
  /** Fields shown on each row or card, in order. */
  visible_fields: FieldRef[];
}

export interface View {
  id: ID;
  workspace_id: ID;
  owner_id: ID;
  parent_id: ID | null;
  position: number;
  name: string;
  /** An emoji, or null. */
  icon: string | null;
  config: ViewConfig;
  /**
   * Who else sees this view in their sidebar. A shared view is a shared lens only:
   * each person sees the tasks they themselves can see through it.
   */
  shared_with: 'none' | 'workspace' | ID[];
  sample: boolean;
  created_at: ISODateTime;
  updated_at: ISODateTime;
}

// ---------------------------------------------------------------- templates

export interface TemplateDefaults {
  title?: string;
  status?: Status;
  assignee_id?: ID | null;
  /** Due this many days after the task is created. */
  due_in_days?: number | null;
  recurrence?: Recurrence | null;
  sharing?: Sharing | null;
  notes?: string;
}

export interface Template {
  id: ID;
  workspace_id: ID;
  owner_id: ID;
  parent_id: ID | null;
  /** A folder only groups other templates in the menu. */
  kind: 'folder' | 'template';
  position: number;
  name: string;
  icon: string | null;
  /** The metadata this template stamps onto a new task. */
  props: PropValues;
  defaults: TemplateDefaults;
  /** Visible to everyone in the workspace when true; otherwise only to its owner. */
  shared: boolean;
  sample: boolean;
  created_at: ISODateTime;
  updated_at: ISODateTime;
}

// ---------------------------------------------------------------- tokens

export interface ApiToken {
  id: ID;
  /** The identity the token acts as. */
  user_id: ID;
  name: string;
  /** First characters of the token, for recognising it in a list. */
  prefix: string;
  created_by: ID;
  created_at: ISODateTime;
  last_used_at: ISODateTime | null;
  revoked_at: ISODateTime | null;
}

// ---------------------------------------------------------------- workspace data held together

/** One workspace's content. The server stores this; ops mutate it. */
export interface WorkspaceData {
  properties: PropertyDef[];
  templates: Template[];
  views: View[];
  tasks: StoredTask[];
}

/** Everything the app loads at start. */
export interface Bootstrap {
  me: User;
  role: Role;
  workspace: Workspace;
  users: User[];
  properties: PropertyDef[];
  templates: Template[];
  views: View[];
  tasks: Task[];
  today: ISODate;
  server_time: ISODateTime;
}

export interface PublicConfig {
  app_name: string;
  google_client_id: string | null;
  dev_login: boolean;
  environment: 'production' | 'preview' | 'local';
}
