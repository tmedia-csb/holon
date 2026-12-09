// A view on screen: its title, its filter, how it is laid out, and the tasks it selects.
import { Fragment, useEffect, useMemo, useState, type ReactNode } from 'react';
import { ChevronDown, ChevronRight, Columns3, Copy, LayoutList, Plus, Save, SlidersHorizontal, Users } from 'lucide-react';
import type { FieldRef, FilterGroup, ID, SortRule, Task, ViewConfig } from '@shared/types';
import { EMPTY_FILTER, isClosed } from '@shared/types';
import {
  DEFAULT_VIEW_CONFIG, NO_GROUP, compareTasks, evaluateView, fieldKind, fieldLabel, groupKeysOf, groupableFields, groupsFor, propField, propIdOf,
  mergeFilters, resolveViewFilter, type GroupInfo,
} from '@shared/filter';
import type { CreateTaskInput } from '@shared/ops';
import { addDays } from '@shared/dates';
import { useAppState, useData, useDerived, type Derived } from '@/lib/store';
import { createTask, duplicateView, updateTask, updateView } from '@/lib/actions';
import { navigate, openTask, useRoute, viewPath } from '@/lib/router';
import { useLocalStorage } from '@/lib/hooks';
import { buildRows, type Row } from '@/lib/rows';
import { draftChanges } from '@/lib/view-draft';
import { dnd, useDropTarget } from '@/lib/dnd';
import { defaultsFromFilter } from '@/lib/defaults';
import { Dot, EmptyState, InlineEdit, Menu, Segmented, Tip, cn } from '@/ui/kit';
import { isOverdue } from '@/ui/date';
import { Glyph } from '@/ui/icons';
import { StatusButton } from '@/ui/status';
import { EmojiPicker, SidebarToggle, freshView } from './shell';
import { FilterButton } from './filters';
import { AssigneeButton, DuePill, InlineAdd, ROW_PAD, RowBadges, RowFields, TaskRow } from './task-row';
import { TemplateMenuItems, QuickAdd, mergeDefaults, requestNewTask, setViewDefaults } from './new-task';

interface Section {
  key: string;
  info: GroupInfo | null;
  rows: Row[];
  /** Tasks that match, not counting context rows. */
  count: number;
}

/** What a task needs in order to belong to a group: dropping or creating it there sets this. */
function groupPatch(field: FieldRef, info: GroupInfo, d: Derived, today: string): CreateTaskInput | null {
  const kind = fieldKind(field, d.props);
  const pid = propIdOf(field);
  if (kind === 'date' && field === 'due_date') {
    if (info.key === 'today') return { due_date: today };
    if (info.key === 'tomorrow') return { due_date: addDays(today, 1) };
    if (info.key === NO_GROUP) return { due_date: null };
    return null;
  }
  if (info.value === undefined) return null;
  if (field === 'status') return { status: info.value as Task['status'] };
  if (field === 'assignee') return { assignee_id: (info.value as ID | null) ?? null };
  if (pid) return { props: { [pid]: kind === 'multi' ? (info.value === null ? [] : [info.value]) : info.value } };
  return null;
}

export function ViewPage({ viewId }: { viewId: ID | null }) {
  const data = useData();
  const d = useDerived();
  const route = useRoute();
  const pending = useAppState().pending;
  const view = viewId ? d.views.get(viewId) ?? null : null;
  // How "All tasks" is laid out is remembered on this device, per person.
  const [allCfg, setAllCfg] = useLocalStorage<ViewConfig>(`facet.all.config.${data.me.id}`, {
    ...DEFAULT_VIEW_CONFIG,
    // Start by showing the first two single-choice properties, so the metadata is on screen from the first look.
    visible_fields: [...d.propList.filter((p) => p.type === 'select').slice(0, 2).map((p) => propField(p.id)), 'assignee', 'due_date'],
  });
  const [collapsed, setCollapsed] = useLocalStorage<Record<string, boolean>>('facet.tasks.collapsed', {});
  // Tasks whose arrow was opened to show subtasks the view leaves out. Kept apart from `collapsed`,
  // because these start shut where every other task with subtasks starts open.
  const [revealed, setRevealed] = useLocalStorage<Record<string, boolean>>('facet.tasks.revealed', {});
  const [adding, setAdding] = useState<{ parentId: ID | null; section: string | null } | null>(null);
  const [renaming, setRenaming] = useState(false);

  const mine = !view || view.owner_id === data.me.id;
  // What has been changed in a saved view since it was last saved: its filter, layout, grouping, sorting or
  // fields. The change shows at once. It is written to the view only when Save is clicked. This page is built
  // afresh for each view, so going to another view, or anywhere else, drops it.
  const [draft, setDraft] = useState<Partial<ViewConfig>>({});
  const changes = useMemo(() => (view ? draftChanges(view.config, draft) : {}), [view, draft]);
  const unsaved = Object.keys(changes).length > 0;
  const config: ViewConfig = useMemo(
    () => (view ? { ...view.config, ...changes } : { ...DEFAULT_VIEW_CONFIG, ...allCfg }),
    [view, changes, allCfg],
  );
  const setConfig = (patch: Partial<ViewConfig>) => {
    if (!view) setAllCfg({ ...config, ...patch });
    else if (mine) setDraft((d) => ({ ...d, ...patch }));
  };
  const saveView = () => {
    if (!view || !mine || !unsaved) return;
    updateView(view.id, { config: changes });
    setDraft({});
  };

  // A view made a moment ago opens with its name selected, ready to be typed over.
  useEffect(() => {
    if (view && freshView.id === view.id) {
      freshView.id = null;
      setRenaming(true);
    }
  }, [view]);

  const inherited = useMemo(() => {
    const list: { from: string; filter: FilterGroup }[] = [];
    if (!view || !config.inherit_parent_filter) return list;
    let cur = view;
    const seen = new Set<ID>([view.id]);
    while ((cur === view ? config : cur.config).inherit_parent_filter && cur.parent_id) {
      const parent = d.views.get(cur.parent_id);
      if (!parent || seen.has(parent.id)) break;
      list.unshift({ from: parent.name, filter: parent.config.filter });
      seen.add(parent.id);
      cur = parent;
    }
    if (list.length === 0 && view.base_filter) list.push({ from: 'the view it was nested in', filter: view.base_filter });
    return list;
  }, [view, config, d.views]);

  // Editing the inherited conditions gives the view its own copy of them, as edited, and it stops following
  // the views above it.
  const ownCopy = (edited: FilterGroup) => setConfig({ inherit_parent_filter: false, filter: mergeFilters(edited, config.filter) });

  const filter = useMemo(() => (view ? resolveViewFilter({ ...view, config }, data.views) : config.filter ?? EMPTY_FILTER), [view, data.views, config]);
  const result = useMemo(() => evaluateView(d.tasks, config, filter, d.fctx), [d, config, filter]);

  // Tell the quick-add dialog what a new task needs to show up here.
  useEffect(() => {
    setViewDefaults(() => defaultsFromFilter(filter, d.fctx), view?.name ?? null);
    return () => setViewDefaults(null);
  }, [filter, d.fctx, view?.name]);

  const groupField = config.layout === 'board' ? config.group_by ?? 'status' : config.group_by;

  const sections: Section[] = useMemo(() => {
    const { matched, context } = result;
    const flat = config.hierarchy === 'flat' || config.layout === 'board';
    // "Manual" order is each task's place among its siblings. In a flat list there are no siblings to speak of,
    // so manual order there means the order of the whole outline.
    const outline = flat && config.sort.every((r) => r.field === 'manual');
    const sort = (list: Task[]) =>
      outline
        ? [...list].sort((a, b) => ((d.rank.get(a.id) ?? 0) - (d.rank.get(b.id) ?? 0)) * (config.sort[0]?.dir === 'desc' ? -1 : 1))
        : [...list].sort((a, b) => compareTasks(a, b, config.sort, d.fctx));
    const out: Section[] = [];

    const build = (roots: Task[], visible: Set<ID> | null) => buildRows({ roots, children: d.children, visible, matched, collapsed, revealed, sort });

    let roots: Task[];
    let visible: Set<ID> | null;
    if (flat) {
      roots = sort(d.tasks.filter((t) => matched.has(t.id)));
      visible = null;
    } else {
      visible = new Set<ID>([...matched, ...context]);
      roots = sort(d.tasks.filter((t) => visible!.has(t.id) && !(t.parent_id && visible!.has(t.parent_id))));
    }

    if (!groupField) {
      out.push({ key: 'all', info: null, ...build(roots, visible) });
      return out;
    }
    const buckets = new Map<string, Task[]>();
    for (const t of roots) {
      for (const key of groupKeysOf(t, groupField, d.fctx)) {
        let list = buckets.get(key);
        if (!list) buckets.set(key, (list = []));
        list.push(t);
      }
    }
    const kind = fieldKind(groupField, d.props);
    const keepEmpty = config.layout === 'board' && ['status', 'select', 'multi', 'person', 'bool'].includes(kind);
    for (const info of groupsFor(groupField, d.fctx, buckets.keys())) {
      const list = buckets.get(info.key) ?? [];
      if (list.length === 0 && (!keepEmpty || info.key === NO_GROUP)) continue;
      out.push({ key: info.key, info, ...build(list, visible) });
    }
    return out;
  }, [result, config.sort, config.hierarchy, config.layout, groupField, d, collapsed, revealed]);

  if (viewId && !view) {
    return (
      <EmptyState
        title="That view is gone."
        body="It was deleted, or it is no longer shared with you."
        action={<button className="btn btn-primary" onClick={() => navigate('/all')}>Go to All tasks</button>}
      />
    );
  }

  const total = result.matched.size;
  const toggle = (id: ID, reveal: boolean) => (reveal ? setRevealed((r) => ({ ...r, [id]: !r[id] })) : setCollapsed((c) => ({ ...c, [id]: !c[id] })));

  const addTask = (title: string, parentId: ID | null, section: Section | null) => {
    if (parentId) {
      createTask({ title, parent_id: parentId });
      setCollapsed((c) => ({ ...c, [parentId]: false }));
      return;
    }
    const fromGroup = groupField && section?.info ? groupPatch(groupField, section.info, d, data.today) ?? {} : {};
    const view$ = defaultsFromFilter(filter, d.fctx);
    createTask(mergeDefaults({ ...view$, props: { ...view$.props, ...(fromGroup.props ?? {}) } }, null, { title, ...fromGroup, props: undefined }));
  };

  const crumbs: { id: ID; name: string }[] = [];
  if (view) {
    let cur = view.parent_id ? d.views.get(view.parent_id) : undefined;
    const seen = new Set<ID>();
    while (cur && !seen.has(cur.id)) {
      crumbs.unshift({ id: cur.id, name: cur.name });
      seen.add(cur.id);
      cur = cur.parent_id ? d.views.get(cur.parent_id) : undefined;
    }
  }
  const owner = view && !mine ? d.users.get(view.owner_id) : null;

  return (
    <>
      <header className="shrink-0 border-b border-line px-4 pt-2.5 pb-3 md:px-6">
        <div className="flex h-6 items-center gap-1 text-[12.5px] text-ink-3">
          <SidebarToggle />
          {crumbs.map((c) => (
            <Fragment key={c.id}>
              <button className="max-w-[160px] truncate rounded-[5px] px-1 hover:bg-hover hover:text-ink" onClick={() => navigate(viewPath(c.id))}>{c.name}</button>
              <ChevronRight className="size-3" />
            </Fragment>
          ))}
          {owner && <span className="flex shrink-0 items-center gap-1"><Users className="size-3.5" />Shared by {owner.name}</span>}
          <span className={cn('ml-auto shrink-0 text-[12px] transition-opacity', pending > 0 ? 'opacity-100' : 'opacity-0')} aria-live="polite">Saving…</span>
        </div>

        <div className="mt-0.5 flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
          <div className="flex min-w-0 items-center gap-2">
            {view && mine ? (
              <EmojiPicker value={view.icon} onPick={(icon) => updateView(view.id, { icon })}>
                <button className="flex size-8 shrink-0 items-center justify-center rounded-[7px] text-ink-3 hover:bg-hover hover:text-ink" aria-label="Change the icon">
                  {view.icon ? <Glyph value={view.icon} size={21} /> : <span className="size-2 rounded-full bg-line-2" />}
                </button>
              </EmojiPicker>
            ) : view?.icon ? (
              <span className="flex size-8 items-center justify-center text-ink-3"><Glyph value={view.icon} size={21} /></span>
            ) : null}
            {view && mine ? (
              <InlineEdit value={view.name} editing={renaming} onEditingChange={setRenaming} onCommit={(name) => updateView(view.id, { name })} className="display min-w-0 truncate text-[20px] leading-[1.3]" ariaLabel="View name" />
            ) : (
              <h1 className="display min-w-0 truncate text-[20px] leading-[1.3]">{view ? view.name : 'All tasks'}</h1>
            )}
            <span className="tabular ml-1 shrink-0 text-[13px] text-ink-3">{total}</span>
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            <Segmented
              value={config.layout === 'board' ? 'board' : 'list'}
              onChange={(layout) => setConfig({ layout })}
              options={[
                { value: 'list', label: <><LayoutList className="size-[14px]" /><span className="hidden lg:inline">List</span></>, title: 'List' },
                { value: 'board', label: <><Columns3 className="size-[14px]" /><span className="hidden lg:inline">Board</span></>, title: 'Board' },
              ]}
            />
            <FilterButton filter={config.filter ?? EMPTY_FILTER} onChange={(f) => setConfig({ filter: f })} disabled={!mine} inherited={inherited} onEditInherited={mine ? ownCopy : undefined} />
            <DisplayMenu config={config} setConfig={setConfig} nested={!!view?.parent_id} disabled={!mine} />
            {view && mine && unsaved && (
              <Tip label="Keep these changes for this view. Leave the view without saving and it goes back to how it was.">
                <button className="btn btn-sm border-transparent bg-accent-soft text-accent-text hover:bg-accent-soft hover:brightness-110" onClick={saveView}>
                  <Save className="size-[14px]" />Save view
                </button>
              </Tip>
            )}
            {view && !mine && (
              <button className="btn btn-sm" onClick={async () => { const id = await duplicateView(view.id); if (id) navigate(viewPath(id)); }}>
                <Copy className="size-[14px]" />Copy to my views
              </button>
            )}
            <div className="ml-1 flex">
              <button className="btn btn-primary rounded-r-none pr-2.5" onClick={() => requestNewTask()}>
                <Plus className="size-[15px]" />New task
              </button>
              <Menu.Root>
                <Menu.Trigger className="btn btn-primary rounded-l-none border-l border-l-paper/25 px-1.5" aria-label="New task from a template">
                  <ChevronDown className="size-[14px]" />
                </Menu.Trigger>
                <Menu.Content align="end" className="min-w-[230px]">
                  <TemplateMenuItems onPick={(t) => t && requestNewTask({ template_id: t.id })} />
                </Menu.Content>
              </Menu.Root>
            </div>
          </div>
        </div>

      </header>

      <div className="min-h-0 flex-1 overflow-auto">
        {config.layout === 'board' ? (
          <Board sections={sections} field={groupField ?? 'status'} fields={config.visible_fields} activeId={route.taskId} onAdd={(title, s) => addTask(title, null, s)} />
        ) : (
          <div className="@container px-2 pb-24 md:px-4" role="table" aria-label={view?.name ?? 'All tasks'}>
            {total === 0 && sections.every((s) => s.rows.length === 0) && (
              <div className="pt-6">
                <EmptyState
                  title={d.tasks.length === 0 ? 'A clean slate.' : 'Nothing matches this view.'}
                  body={d.tasks.length === 0 ? 'Add your first task below. Give it subtasks, a due date, and any properties you like.' : 'Tasks appear here when they match the filter. Anything you add below is given what it needs to match.'}
                />
              </div>
            )}
            {sections.map((s) => (
              <ListSection
                key={s.key}
                section={s}
                grouped={!!groupField}
                fields={config.visible_fields}
                flat={config.hierarchy === 'flat'}
                manual={config.sort[0]?.field === 'manual' && config.hierarchy !== 'flat'}
                activeId={route.taskId}
                adding={adding}
                setAdding={setAdding}
                onToggle={toggle}
                onAdd={(title, parentId) => addTask(title, parentId, s)}
              />
            ))}
          </div>
        )}
      </div>
      <QuickAdd />
    </>
  );
}

// ---------------------------------------------------------------- list

function ListSection({
  section, grouped, fields, flat, manual, activeId, adding, setAdding, onToggle, onAdd,
}: {
  section: Section;
  grouped: boolean;
  fields: FieldRef[];
  flat: boolean;
  manual: boolean;
  activeId: ID | null;
  adding: { parentId: ID | null; section: string | null } | null;
  setAdding: (a: { parentId: ID | null; section: string | null } | null) => void;
  onToggle: (id: ID, reveal: boolean) => void;
  onAdd: (title: string, parentId: ID | null) => void;
}) {
  const data = useData();
  const [open, setOpen] = useLocalStorage<boolean>(`facet.section.${section.key}`, true);
  const addingHere = adding && adding.parentId === null && adding.section === section.key;
  // What needs attention in this group, said in the group's own heading.
  const own = section.rows.filter((r) => !r.context && !isClosed(r.task.status));
  const late = own.filter((r) => isOverdue(r.task.due_date, data.today)).length;
  const dueToday = own.filter((r) => r.task.due_date === data.today).length;
  return (
    <section>
      {grouped && section.info && (
        <button onClick={() => setOpen(!open)} className="sticky top-0 z-10 mt-2 flex h-9 w-full items-center gap-2 border-b border-line bg-paper pr-2 pl-1.5 text-left">
          <ChevronRight className={cn('size-[14px] text-ink-3 transition-transform', open && 'rotate-90')} />
          {section.info.color && <Dot color={section.info.color} />}
          <span className="text-[13px] font-semibold">{section.info.label}</span>
          <span className="tabular text-[12px] text-ink-3">{section.count}</span>
          <span className="ml-auto flex items-center gap-3 text-[12px] text-ink-3">
            {late > 0 && <span className="text-danger">{late} overdue</span>}
            {dueToday > 0 && <span>{dueToday} due today</span>}
          </span>
        </button>
      )}
      {(open || !grouped) && (
        <>
          {section.rows.map((r) => (
            <Fragment key={r.task.id}>
              <TaskRow
                task={r.task}
                level={r.level}
                context={r.context}
                hasKids={r.hasKids}
                expanded={r.expanded}
                onToggle={() => onToggle(r.task.id, r.reveal)}
                fields={fields}
                active={activeId === r.task.id}
                draggable={manual || !flat}
                showPath={flat}
                onAddChild={() => setAdding({ parentId: r.task.id, section: section.key })}
              />
              {adding && adding.parentId === r.task.id && adding.section === section.key && (
                <InlineAdd level={r.level + 1} placeholder="New subtask" onSubmit={(title) => onAdd(title, r.task.id)} onCancel={() => setAdding(null)} />
              )}
            </Fragment>
          ))}
          {addingHere ? (
            <InlineAdd level={0} onSubmit={(title) => onAdd(title, null)} onCancel={() => setAdding(null)} />
          ) : (
            <button
              onClick={() => setAdding({ parentId: null, section: section.key })}
              className="flex h-[38px] w-full items-center gap-2 border-b border-line text-[13.5px] text-ink-3 transition-colors hover:bg-hover hover:text-ink-2"
              style={{ paddingLeft: ROW_PAD + 30 }}
            >
              <Plus className="size-[15px]" />
              New task{grouped && section.info ? ` in ${section.info.label}` : ''}
            </button>
          )}
        </>
      )}
    </section>
  );
}

// ---------------------------------------------------------------- board

function Board({ sections, field, fields, activeId, onAdd }: { sections: Section[]; field: FieldRef; fields: FieldRef[]; activeId: ID | null; onAdd: (title: string, s: Section) => void }) {
  return (
    <div className="flex h-full min-w-max gap-3 px-4 pt-4 pb-6 md:px-6">
      {sections.map((s) => <BoardColumn key={s.key} section={s} field={field} fields={fields} activeId={activeId} onAdd={onAdd} />)}
      {sections.length === 0 && <EmptyState title="Nothing matches this view." body="Add a task, or loosen the filter." />}
    </div>
  );
}

function BoardColumn({ section, field, fields, activeId, onAdd }: { section: Section; field: FieldRef; fields: FieldRef[]; activeId: ID | null; onAdd: (title: string, s: Section) => void }) {
  const data = useData();
  const d = useDerived();
  const [adding, setAdding] = useState(false);
  const patch = section.info ? groupPatch(field, section.info, d, data.today) : null;
  const drop = useDropTarget({
    kind: 'task',
    allowInside: false,
    accepts: () => patch !== null,
    onDrop: (p) => {
      if (!patch) return;
      const task = d.byId.get(p.id);
      if (!task) return;
      const pid = propIdOf(field);
      // Moving between columns of a multi-select swaps the one option, leaving the task's other options alone.
      if (pid && fieldKind(field, d.props) === 'multi') {
        const from = groupKeysOf(task, field, d.fctx);
        const have = (Array.isArray(task.effective_props[pid]) ? task.effective_props[pid] : []) as string[];
        const next = [...have.filter((x) => !from.includes(x) || from.length > 1), ...(section.info!.value ? [String(section.info!.value)] : [])];
        void updateTask(p.id, { props: { [pid]: [...new Set(next)] } });
        return;
      }
      void updateTask(p.id, patch);
    },
  });
  return (
    <div {...drop.handlers} className={cn('flex w-[292px] shrink-0 flex-col rounded-[10px] bg-hover/70 p-1.5 transition-colors', drop.pos && 'bg-active')}>
      <div className="flex h-8 shrink-0 items-center gap-2 px-1.5">
        {section.info?.color && <Dot color={section.info.color} />}
        <span className="truncate text-[13px] font-semibold">{section.info?.label ?? 'Tasks'}</span>
        <span className="tabular text-[12px] text-ink-3">{section.count}</span>
        <button className="icon-btn ml-auto size-6" onClick={() => setAdding(true)} aria-label={`New task in ${section.info?.label ?? 'this column'}`}><Plus className="size-[14px]" /></button>
      </div>
      <div className="flex min-h-[40px] flex-1 flex-col gap-1.5 overflow-y-auto pt-1 pb-0.5">
        {section.rows.map((r) => <Card key={r.task.id} task={r.task} fields={fields} active={activeId === r.task.id} />)}
        {adding && (
          <div className="overflow-hidden rounded-[8px] border border-line-2 bg-surface [&>div]:border-b-0">
            <InlineAdd level={-1} onSubmit={(title) => onAdd(title, section)} onCancel={() => setAdding(false)} />
          </div>
        )}
      </div>
    </div>
  );
}

function Card({ task, fields, active }: { task: Task; fields: FieldRef[]; active: boolean }) {
  const closed = isClosed(task.status);
  const path = task.path.length ? task.path.map((p) => p.title ?? 'Private').join(' › ') : null;
  return (
    <div
      data-task-card={task.id}
      draggable
      onDragStart={(e) => dnd.start(e, { kind: 'task', id: task.id })}
      onDragEnd={() => dnd.end()}
      onClick={() => openTask(task.id)}
      className={cn(
        'group/row cursor-default rounded-[8px] border bg-surface p-2.5 transition-colors hover:border-line-2',
        active ? 'border-ink-3' : 'border-line',
      )}
    >
      <div className="flex items-start gap-1.5">
        <StatusButton task={task} className="-mt-[1px] -ml-0.5" />
        <div className="min-w-0 flex-1">
          <div className={cn('text-[13.5px] leading-snug', closed && 'text-ink-3 line-through')}>{task.title}</div>
          {path && <div className="mt-0.5 truncate text-[11.5px] text-ink-3">{path}</div>}
        </div>
      </div>
      <div className="mt-2 flex flex-wrap items-center gap-1.5">
        <RowFields task={task} fields={fields} compact />
        <RowBadges task={task} />
        <span className="ml-auto flex items-center gap-1">
          {fields.includes('due_date') && <DuePill task={task} />}
          {fields.includes('assignee') && <AssigneeButton task={task} />}
        </span>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- display options

function DisplayMenu({ config, setConfig, nested, disabled }: { config: ViewConfig; setConfig: (p: Partial<ViewConfig>) => void; nested: boolean; disabled?: boolean }) {
  const d = useDerived();
  const sort: SortRule = config.sort[0] ?? { field: 'manual', dir: 'asc' };
  const sortFields: (FieldRef | 'manual')[] = ['manual', 'due_date', 'title', 'status', 'assignee', 'created_at', 'updated_at', 'completed_at', ...d.propList.map((p) => propField(p.id))];
  const fieldChoices: FieldRef[] = ['assignee', 'due_date', ...d.propList.map((p) => propField(p.id)), 'status', 'owner', 'created_at', 'updated_at', 'completed_at'];
  const toggleField = (f: FieldRef) =>
    setConfig({ visible_fields: config.visible_fields.includes(f) ? config.visible_fields.filter((x) => x !== f) : [...config.visible_fields, f] });
  const groupOptions = groupableFields(d.propList);
  const label = (f: FieldRef | 'manual') => fieldLabel(f, d.props);
  return (
    <Menu.Root>
      <Tip label={disabled ? 'This view belongs to someone else. Copy it to change it.' : 'Group, sort and choose fields'}>
        <Menu.Trigger className="btn btn-ghost btn-sm" disabled={disabled}>
          <SlidersHorizontal className="size-[14px]" /><span className="hidden sm:inline">Display</span>
        </Menu.Trigger>
      </Tip>
      <Menu.Content align="end" className="w-[250px]">
        <Menu.Sub>
          <Menu.SubTrigger>Group by<span className="ml-auto pr-1 text-[12px] text-ink-3">{config.group_by ? label(config.group_by) : config.layout === 'board' ? 'Status' : 'None'}</span></Menu.SubTrigger>
          <Menu.SubContent>
            {config.layout !== 'board' && <Menu.Check checked={!config.group_by} onSelect={() => setConfig({ group_by: null })}>None</Menu.Check>}
            {groupOptions.map((f) => (
              <Menu.Check key={f} checked={config.group_by === f || (config.layout === 'board' && !config.group_by && f === 'status')} onSelect={() => setConfig({ group_by: f })}>{label(f)}</Menu.Check>
            ))}
          </Menu.SubContent>
        </Menu.Sub>
        <Menu.Sub>
          <Menu.SubTrigger>Sort by<span className="ml-auto pr-1 text-[12px] text-ink-3">{label(sort.field)}</span></Menu.SubTrigger>
          <Menu.SubContent>
            {sortFields.map((f) => (
              <Menu.Check key={f} checked={sort.field === f} onSelect={() => setConfig({ sort: [{ field: f, dir: f === 'manual' ? 'asc' : sort.dir }] })}>{label(f)}</Menu.Check>
            ))}
            {sort.field !== 'manual' && (
              <>
                <Menu.Separator />
                <Menu.Check checked={sort.dir === 'asc'} onSelect={() => setConfig({ sort: [{ ...sort, dir: 'asc' }] })}>Ascending</Menu.Check>
                <Menu.Check checked={sort.dir === 'desc'} onSelect={() => setConfig({ sort: [{ ...sort, dir: 'desc' }] })}>Descending</Menu.Check>
              </>
            )}
          </Menu.SubContent>
        </Menu.Sub>
        <Menu.Sub>
          <Menu.SubTrigger>Fields shown<span className="ml-auto pr-1 text-[12px] text-ink-3">{config.visible_fields.length}</span></Menu.SubTrigger>
          <Menu.SubContent className="w-[220px]">
            {fieldChoices.map((f) => <Menu.Check key={f} keepOpen checked={config.visible_fields.includes(f)} onSelect={() => toggleField(f)}>{label(f)}</Menu.Check>)}
          </Menu.SubContent>
        </Menu.Sub>
        <Menu.Separator />
        <Menu.Check keepOpen checked={config.show_closed} onSelect={() => setConfig({ show_closed: !config.show_closed })}>Show closed tasks</Menu.Check>
        {config.layout !== 'board' && (
          <Menu.Check keepOpen checked={config.hierarchy === 'tree'} onSelect={() => setConfig({ hierarchy: config.hierarchy === 'tree' ? 'flat' : 'tree' })}>Keep tasks nested</Menu.Check>
        )}
        {nested && (
          <Menu.Check keepOpen checked={config.inherit_parent_filter} onSelect={() => setConfig({ inherit_parent_filter: !config.inherit_parent_filter })}>Narrow the view above it</Menu.Check>
        )}
      </Menu.Content>
    </Menu.Root>
  );
}

export type { ReactNode };
