// A task, opened: everything about it in one panel beside the list.
import { Fragment, useEffect, useMemo, useState, type ReactNode } from 'react';
import {
  CalendarCheck, CalendarDays, CalendarPlus, ChevronRight, Copy, CornerLeftUp, Ellipsis, Globe, Link as LinkIcon, Lock, Plus, Repeat, RotateCcw, Send,
  User as UserIcon, Users, X,
} from 'lucide-react';
import type { ID, PropType, PropertyDef, Recurrence, Sharing, Task, TaskEvent } from '@shared/types';
import { MAX_TASK_DEPTH, PROP_TYPES, STATUS_LABEL } from '@shared/types';
import { describeRecurrence, describeRecurrenceMode } from '@shared/recurrence';
import { dateOfInstant, formatDateShort } from '@shared/dates';
import { api } from '@/lib/api';
import { useData, useDerived } from '@/lib/store';
import { addComment, createProperty, createTask, duplicateTask, sendToCalendar, updateTask } from '@/lib/actions';
import { closeTask, openTask } from '@/lib/router';
import { useIsNarrow } from '@/lib/hooks';
import { toast } from '@/lib/toast';
import { Avatar, InlineEdit, Menu, Pop, Switch, Tip, cn } from '@/ui/kit';
import { StatusButton, StatusSelect } from '@/ui/status';
import { dueLabel, isOverdue } from '@/ui/date';
import { DEFAULT_RECURRENCE, DueEditor, RecurrenceForm } from './due-editor';
import { ComboList, PersonLabel, PersonPicker, PropEditor } from '@/ui/fields';
import { InlineAdd, TaskMenuItems, TaskRow } from './task-row';
import { NotesEditor } from './notes';

const PROP_TYPE_LABEL: Record<PropType, string> = {
  text: 'Text', number: 'Number', select: 'Select (one option)', multi_select: 'Multi-select (several options)', date: 'Date', checkbox: 'Checkbox', url: 'Link', person: 'Person',
};

/**
 * What has a job of its own when it is clicked: the open task itself, another task's row or card, and any
 * control or field. A click that lands on one of these does that job and leaves the open task alone.
 * Everything else on the page is empty space, and a click there closes the open task.
 */
const HAS_ITS_OWN_JOB = [
  'aside[aria-label="Task details"]',
  '[data-task-row]', '[data-task-card]',
  'a[href]', 'button', 'input', 'textarea', 'select', 'label', 'summary',
  '[contenteditable=""]', '[contenteditable="true"]',
  '[role="button"]', '[role="link"]', '[role="textbox"]', '[role="combobox"]', '[role="switch"]', '[role="checkbox"]', '[role="tab"]',
  '[role="menu"]', '[role="menuitem"]', '[role="menuitemcheckbox"]', '[role="listbox"]', '[role="option"]',
  '[role="dialog"]', '[role="tooltip"]', '[role="status"]', '[role="alert"]',
  '[data-radix-popper-content-wrapper]',
  '[tabindex]:not([tabindex="-1"])',
  '[draggable="true"]',
].join(', ');

/** A menu, popover or dialog that is open. A click made while one is open belongs to it: it picks from it or dismisses it. */
const OPEN_LAYER = '[data-radix-popper-content-wrapper], [role="dialog"][data-state="open"], [role="menu"]';

const isEmptySpace = (target: EventTarget | null): boolean => target instanceof Element && target.isConnected && !target.closest(HAS_ITS_OWN_JOB);

/** True when the press landed on a scrollbar at the edge of what was pressed, which is scrolling, not clicking. */
const onScrollbar = (e: PointerEvent): boolean => {
  const el = e.target;
  if (!(el instanceof HTMLElement)) return false;
  return (el.offsetWidth > el.clientWidth && e.offsetX >= el.clientWidth) || (el.offsetHeight > el.clientHeight && e.offsetY >= el.clientHeight);
};

export function TaskPanel({ taskId }: { taskId: ID }) {
  const d = useDerived();
  const overlay = useIsNarrow(1180);
  const task = d.byId.get(taskId);

  // A click on empty space outside the open task closes it. Another task's row opens that task, and a
  // button, menu or field does its own job and leaves this one open. When the panel lies over the page
  // on a narrow window, the dimmed backdrop below already does this.
  useEffect(() => {
    if (overlay) return;
    // Where the press began, so that dragging from inside the panel to outside it (selecting notes, say) is not a click outside.
    let press: { onEmptySpace: boolean; address: string } | null = null;
    const onPress = (e: PointerEvent) => {
      press = {
        onEmptySpace: e.button === 0 && !document.querySelector(OPEN_LAYER) && !onScrollbar(e) && isEmptySpace(e.target),
        address: window.location.href,
      };
    };
    const onClick = (e: MouseEvent) => {
      const began = press;
      press = null;
      if (!began?.onEmptySpace || e.button !== 0 || !isEmptySpace(e.target)) return;
      // The click already took the person somewhere: a view in the sidebar, say. That is not a click on empty space.
      if (window.location.href !== began.address) return;
      // Text was being selected, which ends in a click as well.
      if (window.getSelection()?.toString()) return;
      closeTask();
    };
    document.addEventListener('pointerdown', onPress, true);
    document.addEventListener('click', onClick);
    return () => {
      document.removeEventListener('pointerdown', onPress, true);
      document.removeEventListener('click', onClick);
    };
  }, [overlay]);

  // Escape closes the panel, but only when nothing else wants the key. This listens in the capture phase,
  // before any menu or popover has reacted, so "is one open?" is asked while it still is.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      if (document.querySelector('[data-radix-popper-content-wrapper], [role="dialog"][data-state="open"], [role="menu"]')) return;
      const el = e.target as HTMLElement | null;
      if (el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT' || el.isContentEditable)) {
        // The first Escape leaves the field (the field's own handler restores its text); the next one closes the panel.
        window.setTimeout(() => el.blur(), 0);
        return;
      }
      closeTask();
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, []);

  return (
    <>
      {overlay && <div className="fixed inset-0 z-20 bg-black/25 animate-fade dark:bg-black/50" onClick={closeTask} />}
      <aside
        aria-label="Task details"
        className={cn(
          'z-30 flex h-full flex-col bg-surface animate-slide-in',
          overlay ? 'fixed inset-y-0 right-0 w-full max-w-[580px] shadow-panel' : 'w-[min(580px,44vw)] shrink-0 border-l border-line',
        )}
      >
        {task ? <Body task={task} /> : <Gone />}
      </aside>
    </>
  );
}

function Gone() {
  return (
    <div className="flex h-full flex-col">
      <div className="flex h-12 items-center justify-end px-3"><button className="icon-btn" onClick={closeTask} aria-label="Close"><X className="size-4" /></button></div>
      <div className="flex flex-1 flex-col items-center justify-center px-8 text-center">
        <div className="display text-[15px]">This task is not here.</div>
        <p className="mt-2 text-[13.5px] text-ink-2">It was deleted, or it is not shared with you.</p>
      </div>
    </div>
  );
}

function Field({ label, children, hint }: { label: ReactNode; children: ReactNode; hint?: ReactNode }) {
  return (
    <div className="group/row flex min-h-8 items-start gap-2">
      <div className="flex h-8 w-[112px] shrink-0 items-center truncate text-[12.5px] text-ink-3">{label}</div>
      <div className="flex min-w-0 flex-1 items-center gap-1">
        <div className="min-w-0 flex-1">{children}</div>
        {hint}
      </div>
    </div>
  );
}

function Body({ task }: { task: Task }) {
  const data = useData();
  const d = useDerived();
  const canAdmin = task.owner_id === data.me.id || data.role === 'owner';
  const [addingSub, setAddingSub] = useState(false);
  const [dueOpen, setDueOpen] = useState(false);
  // Which subtasks in the list below have been opened to show their own subtasks.
  const [openSubs, setOpenSubs] = useState<Record<ID, boolean>>({});
  const children = d.children.get(task.id) ?? [];
  const doneKids = children.filter((c) => c.status === 'complete' || c.status === 'skipped').length;
  const assignee = task.assignee_id ? d.users.get(task.assignee_id) : undefined;
  const overdue = isOverdue(task.due_date, data.today) && task.status !== 'complete' && task.status !== 'skipped';
  const template = task.template_id ? data.templates.find((t) => t.id === task.template_id) : undefined;

  // The whole way down to this task: every task above it, top first, then the task itself. Nothing is cut
  // short. A long trail runs on to more lines, and the buttons beside it stay on the first one.
  const trail = [...task.path, { id: task.id, title: task.title as string | null }];

  // A subtask that has subtasks of its own opens in place, at every level.
  const subRows = (list: Task[], level: number): ReactNode =>
    list.map((c) => {
      const kids = d.children.get(c.id) ?? [];
      const open = kids.length > 0 && !!openSubs[c.id];
      return (
        <Fragment key={c.id}>
          <TaskRow
            task={c}
            level={level}
            hasKids={kids.length > 0}
            expanded={open}
            onToggle={() => setOpenSubs((s) => ({ ...s, [c.id]: !s[c.id] }))}
            fields={['due_date', 'assignee']}
            onAddChild={() => openTask(c.id)}
          />
          {open && subRows(kids, level + 1)}
        </Fragment>
      );
    });

  return (
    <>
      <div className="flex min-h-12 shrink-0 items-start gap-1 border-b border-line pr-2 pl-4">
        <nav className="flex min-w-0 flex-1 flex-wrap items-center gap-x-0.5 gap-y-0.5 py-[14px] text-[12.5px] leading-5 text-ink-3" aria-label="Where this task sits">
          {trail.map((p, i) => {
            const here = i === trail.length - 1;
            return (
              <span key={p.id} className="flex min-w-0 items-center gap-0.5">
                {p.title === null ? (
                  <span className="flex items-center gap-1 px-1"><Lock className="size-3" />Private</span>
                ) : here ? (
                  <span aria-current="page" className="min-w-0 px-1 text-ink-2 [overflow-wrap:anywhere]">{p.title}</span>
                ) : (
                  <button className="min-w-0 rounded-[2px] px-1 text-left [overflow-wrap:anywhere] hover:bg-hover hover:text-ink" onClick={() => openTask(p.id)}>{p.title}</button>
                )}
                {!here && <ChevronRight className="size-3 shrink-0" />}
              </span>
            );
          })}
        </nav>
        <div className="flex h-12 shrink-0 items-center gap-1">
          <Tip label={task.calendar_sent_at ? 'Sent to Google Calendar. Send again' : 'Send to Google Calendar'}>
            <button className="icon-btn" onClick={() => sendToCalendar(task)} aria-label="Send to Google Calendar">
              {task.calendar_sent_at ? <CalendarCheck className="size-4" /> : <CalendarPlus className="size-4" />}
            </button>
          </Tip>
          <Tip label="Duplicate">
            <button className="icon-btn" onClick={async () => { const id = await duplicateTask(task.id); if (id) openTask(id); }} aria-label="Duplicate"><Copy className="size-4" /></button>
          </Tip>
          <Tip label="Copy link">
            <button
              className="icon-btn"
              aria-label="Copy link"
              onClick={() => {
                void navigator.clipboard?.writeText(`${window.location.origin}/all?t=${task.id}`);
                toast('Link copied.');
              }}
            >
              <LinkIcon className="size-4" />
            </button>
          </Tip>
          <Menu.Root>
            <Menu.Trigger className="icon-btn" aria-label="More"><Ellipsis className="size-4" /></Menu.Trigger>
            <Menu.Content align="end"><TaskMenuItems task={task} showOpen={false} onAddSubtask={() => setAddingSub(true)} /></Menu.Content>
          </Menu.Root>
          <Tip label="Close" keys="esc"><button className="icon-btn" onClick={closeTask} aria-label="Close"><X className="size-4" /></button></Tip>
        </div>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto px-5 pt-5 pb-16">
        <div className="flex items-start gap-2">
          <StatusButton task={task} size={20} className="mt-[3px] size-7" />
          <InlineEdit
            multiline
            value={task.title}
            onCommit={(title) => void updateTask(task.id, { title })}
            className="block w-full text-[21px] leading-[1.3] font-semibold tracking-[-0.015em]"
            ariaLabel="Task title"
          />
        </div>

        <div className="mt-4 flex flex-col">
          <Field label="Status"><StatusSelect task={task} /></Field>
          <Field label="Assignee">
            <PersonPicker value={task.assignee_id} noneLabel="Unassigned" onChange={(id) => void updateTask(task.id, { assignee_id: id })}>
              <button className="btn btn-ghost btn-sm -ml-2 max-w-full px-2">
                {assignee ? <PersonLabel user={assignee} /> : <span className="flex items-center gap-1.5 text-ink-3"><UserIcon className="size-[14px]" />Unassigned</span>}
              </button>
            </PersonPicker>
          </Field>
          <Field label="Due">
            <Pop.Root open={dueOpen} onOpenChange={setDueOpen}>
              <Pop.Trigger asChild>
                <button className={cn('btn btn-ghost btn-sm tabular -ml-2 px-2', overdue && 'text-danger')}>
                  {task.due_date ? dueLabel(task.due_date, task.due_time, data.today) : <span className="flex items-center gap-1.5 text-ink-3"><CalendarDays className="size-[14px]" />No date</span>}
                </button>
              </Pop.Trigger>
              <Pop.Content>
                <DueEditor task={task} onClose={() => setDueOpen(false)} />
              </Pop.Content>
            </Pop.Root>
          </Field>
          <Field label="Repeats"><RecurrenceControl task={task} /></Field>
          <Field label="Visible to"><SharingControl task={task} canAdmin={canAdmin} /></Field>
        </div>

        <Properties task={task} />

        {template && <div className="mt-2 text-[12px] text-ink-3">Made from the template “{template.name}”.</div>}

        <div className="mt-6"><NotesEditor taskId={task.id} excerpt={task.notes_excerpt} length={task.notes_length} /></div>

        <div className="mt-7">
          <div className="mb-1 flex h-7 items-center gap-2">
            <span className="section-title">Subtasks</span>
            {children.length > 0 && <span className="tabular text-[12px] text-ink-3">{doneKids}/{children.length}</span>}
            {task.depth < MAX_TASK_DEPTH && (
              <button className="icon-btn ml-auto size-6" onClick={() => setAddingSub(true)} aria-label="Add a subtask"><Plus className="size-[14px]" /></button>
            )}
          </div>
          <div className="-mx-1.5">
            {subRows(children, 0)}
            {task.depth >= MAX_TASK_DEPTH ? (
              <p className="px-1.5 py-1 text-[12.5px] text-ink-3">This is the deepest level. Tasks nest {MAX_TASK_DEPTH} levels down.</p>
            ) : addingSub ? (
              <InlineAdd level={0} placeholder="New subtask" onSubmit={(title) => void createTask({ title, parent_id: task.id })} onCancel={() => setAddingSub(false)} />
            ) : (
              <button onClick={() => setAddingSub(true)} className="flex h-9 w-full items-center gap-2 rounded-[3px] pl-[30px] text-[13.5px] text-ink-3 hover:bg-hover hover:text-ink-2">
                <Plus className="size-[15px]" />Add a subtask
              </button>
            )}
          </div>
        </div>

        <Activity task={task} />
      </div>
    </>
  );
}

// ---------------------------------------------------------------- properties

function Properties({ task }: { task: Task }) {
  const d = useDerived();
  const [extra, setExtra] = useState<ID[]>([]);
  const [adding, setAdding] = useState(false);
  const [naming, setNaming] = useState<string | null>(null);

  // Show every property that has a value here (own or inherited), plus any the person just added.
  const shown = d.propList.filter((p) => p.id in task.props || p.id in task.effective_props || extra.includes(p.id));
  const hidden = d.propList.filter((p) => !shown.includes(p));
  // Takes a just-added property back off the list. Without this, removing it would leave an empty row behind.
  const drop = (id: ID) => setExtra((e) => e.filter((x) => x !== id));

  return (
    <div className="mt-4 border-t border-line pt-3">
      <div className="mb-0.5 flex h-7 items-center">
        <span className="section-title">Properties</span>
      </div>
      {shown.map((def) => <PropertyRow key={def.id} task={task} def={def} added={extra.includes(def.id)} onDrop={() => drop(def.id)} />)}
      {shown.length === 0 && <p className="pb-1 text-[12.5px] leading-relaxed text-ink-3">Properties are your own metadata. Subtasks inherit them, and views filter on them.</p>}

      <Pop.Root
        open={adding}
        onOpenChange={(o) => {
          setAdding(o);
          if (!o) setNaming(null);
        }}
      >
        <Pop.Trigger asChild>
          <button className="btn btn-ghost btn-sm -ml-2 mt-0.5 px-2 text-ink-3"><Plus className="size-[14px]" />Add a property</button>
        </Pop.Trigger>
        <Pop.Content>
          {naming === null ? (
            <ComboList
              items={hidden.map((p) => ({ key: p.id, label: p.name, hint: PROP_TYPE_LABEL[p.type].split(' ')[0].toLowerCase() }))}
              placeholder="Find or create a property…"
              emptyText="Type a name to create a property."
              createLabel="Create"
              onPick={(id) => {
                setExtra((e) => [...e, id]);
                setAdding(false);
              }}
              onCreate={(name) => setNaming(name)}
            />
          ) : (
            <div className="w-[260px] p-1">
              <div className="menu-label">What kind of value is “{naming}”?</div>
              {PROP_TYPES.map((type) => (
                <button
                  key={type}
                  className="flex h-[30px] w-full items-center rounded-[2px] px-2 text-left text-[13px] hover:bg-hover"
                  onClick={() => {
                    const id = createProperty({ name: naming, type });
                    setExtra((e) => [...e, id]);
                    setAdding(false);
                    setNaming(null);
                  }}
                >
                  {PROP_TYPE_LABEL[type]}
                </button>
              ))}
            </div>
          )}
        </Pop.Content>
      </Pop.Root>
    </div>
  );
}

/**
 * One property on a task. `added` is true for a property the person has just put on the list from
 * "Add a property"; until it is given a value nothing is saved, and `onDrop` takes the row off again.
 */
function PropertyRow({ task, def, added, onDrop }: { task: Task; def: PropertyDef; added: boolean; onDrop: () => void }) {
  const d = useDerived();
  const own = def.id in task.props;
  const ownValue = task.props[def.id];
  const blocked = own && ownValue === null; // explicitly empty here
  const sourceId = task.inherited_from[def.id];
  const inherited = !own && sourceId !== undefined;
  const source = sourceId ? d.byId.get(sourceId) : undefined;
  // Does an ancestor hold a value that this task's own value is covering?
  const parent = task.parent_id ? d.byId.get(task.parent_id) : undefined;
  const parentHas = parent ? def.id in parent.effective_props : task.ctx ? def.id in task.ctx.base_props : false;

  const set = (value: unknown) => void updateTask(task.id, { props: { [def.id]: value } });
  // Removing takes the row off as well as the value. If a task above holds a value, the row stays and shows that one.
  const unset = () => {
    onDrop();
    void updateTask(task.id, { props_unset: [def.id] });
  };

  let hint: ReactNode = null;
  if (inherited) {
    hint = (
      <>
        <Tip label={source ? `Inherited from “${source.title}”. Change it here to give this task its own value.` : 'Inherited from a task above this one.'}>
          <button className="flex h-6 max-w-[150px] shrink-0 items-center gap-1 rounded-[2px] px-1.5 text-[11.5px] text-ink-3 hover:bg-hover hover:text-ink" onClick={() => source && openTask(source.id)}>
            <CornerLeftUp className="size-3 shrink-0" /><span className="truncate">{source?.title ?? 'inherited'}</span>
          </button>
        </Tip>
        <Tip label="Leave it empty on this task">
          <button className="icon-btn size-6 opacity-0 group-hover/row:opacity-100 focus-visible:opacity-100" onClick={() => set(null)} aria-label={`Leave ${def.name} empty here`}><X className="size-3.5" /></button>
        </Tip>
      </>
    );
  } else if (own) {
    hint = (
      <Tip label={parentHas ? 'Go back to the inherited value' : 'Remove'}>
        <button className={cn('icon-btn size-6', !blocked && 'opacity-0 group-hover/row:opacity-100 focus-visible:opacity-100')} onClick={unset} aria-label={parentHas ? `Use the inherited ${def.name}` : `Remove ${def.name}`}>
          {parentHas ? <RotateCcw className="size-3.5" /> : <X className="size-3.5" />}
        </button>
      </Tip>
    );
  } else if (added) {
    // Just added and still empty. Always shown, because nothing else on the row says it can be taken back.
    hint = (
      <Tip label="Remove">
        <button className="icon-btn size-6" onClick={onDrop} aria-label={`Remove ${def.name}`}><X className="size-3.5" /></button>
      </Tip>
    );
  }

  return (
    <Field label={<span title={def.description || def.name}>{def.name}</span>} hint={hint}>
      <PropEditor def={def} value={blocked ? null : own ? ownValue : task.effective_props[def.id]} dim={inherited} placeholder={blocked ? 'Empty here' : 'Empty'} onChange={set} />
    </Field>
  );
}

// ---------------------------------------------------------------- repeats

function RecurrenceControl({ task }: { task: Task }) {
  const rec = task.recurrence;
  const set = (next: Recurrence | null) => void updateTask(task.id, { recurrence: next });
  const base: Recurrence = rec ?? DEFAULT_RECURRENCE;

  return (
    <Pop.Root>
      <Pop.Trigger asChild>
        <button className="btn btn-ghost btn-sm -ml-2 h-auto min-h-7 max-w-full px-2 py-1 text-left whitespace-normal">
          {rec ? <span className="flex items-start gap-1.5"><Repeat className="mt-[2px] size-[14px] shrink-0" /><span>{describeRecurrence(rec)}</span></span> : <span className="flex items-center gap-1.5 text-ink-3"><Repeat className="size-[14px]" />Does not repeat</span>}
        </button>
      </Pop.Trigger>
      <Pop.Content className="w-[320px] p-3">
        <RecurrenceForm value={base} dueDate={task.due_date} onChange={set} />
        <div className="mt-4 flex items-center justify-between border-t border-line pt-3">
          {rec ? <button className="btn btn-ghost btn-sm text-danger" onClick={() => set(null)}>Stop repeating</button> : <span className="text-[12px] text-ink-3">Not repeating yet.</span>}
          {!rec ? <button className="btn btn-primary btn-sm" onClick={() => set(base)}>Repeat</button> : <span className="text-[12px] text-ink-3">{describeRecurrenceMode(rec)}</span>}
        </div>
      </Pop.Content>
    </Pop.Root>
  );
}

// ---------------------------------------------------------------- sharing

function SharingControl({ task, canAdmin }: { task: Task; canAdmin: boolean }) {
  const data = useData();
  const d = useDerived();
  const eff = task.effective_sharing;
  const own = task.sharing;
  const from = task.sharing_from ? d.byId.get(task.sharing_from) : undefined;
  const hasParent = !!task.parent_id;
  const others = d.members.filter((u) => u.id !== task.owner_id);
  const set = (s: Sharing | null) => void updateTask(task.id, { sharing: s });
  const ids = eff.mode === 'users' ? eff.user_ids : [];
  const names = ids.map((id) => d.users.get(id)?.name.split(' ')[0]).filter(Boolean);

  const summary =
    eff.mode === 'workspace' ? <><Globe className="size-[14px]" />Everyone in {data.workspace.name}</>
    : eff.mode === 'users' && names.length ? <><Users className="size-[14px]" />{names.join(', ')}</>
    : <><Lock className="size-[14px]" />Only you{task.assignee_id && task.assignee_id !== data.me.id ? ' and the assignee' : ''}</>;
  const inheriting = hasParent && own === null;
  const item = (on: boolean) => cn('flex w-full items-start gap-2 rounded-[3px] px-2 py-1.5 text-left text-[13px] hover:bg-hover disabled:opacity-50', on && 'bg-hover');

  return (
    <Pop.Root>
      <Pop.Trigger asChild>
        <button className="btn btn-ghost btn-sm -ml-2 max-w-full px-2">
          <span className="flex min-w-0 items-center gap-1.5 truncate">{task.owner_id === data.me.id ? summary : <><Users className="size-[14px]" />Shared with you</>}</span>
          {inheriting && <span className="shrink-0 text-[11.5px] text-ink-3">· follows parent</span>}
        </button>
      </Pop.Trigger>
      <Pop.Content className="w-[300px] p-1.5">
        {!canAdmin && <p className="px-2 pt-1 pb-2 text-[12.5px] text-ink-3">Only {d.users.get(task.owner_id)?.name ?? 'its creator'} can change who sees this task.</p>}
        {hasParent && (
          <button disabled={!canAdmin} className={item(own === null)} onClick={() => set(null)}>
            <CornerLeftUp className="mt-[3px] size-[14px] shrink-0 text-ink-2" />
            <span><span className="font-medium">Follow the task above</span><span className="block text-[12px] text-ink-3">{from ? `Currently set by “${from.title}”.` : 'Whoever can see the parent can see this.'}</span></span>
          </button>
        )}
        <button disabled={!canAdmin} className={item(hasParent ? own?.mode === 'private' : eff.mode === 'private')} onClick={() => set(hasParent ? { mode: 'private' } : null)}>
          <Lock className="mt-[3px] size-[14px] shrink-0 text-ink-2" />
          <span><span className="font-medium">Private</span><span className="block text-[12px] text-ink-3">Only its creator, and its assignee if it has one.</span></span>
        </button>
        <button disabled={!canAdmin} className={item(own?.mode === 'workspace')} onClick={() => set({ mode: 'workspace' })}>
          <Globe className="mt-[3px] size-[14px] shrink-0 text-ink-2" />
          <span><span className="font-medium">Everyone in {data.workspace.name}</span><span className="block text-[12px] text-ink-3">Every person in the workspace. Not agents.</span></span>
        </button>
        {others.length > 0 && <div className="menu-label">Or pick people</div>}
        {others.map((u) => {
          const on = own?.mode === 'users' && own.user_ids.includes(u.id);
          return (
            <button
              key={u.id}
              disabled={!canAdmin}
              className={cn('flex h-[30px] w-full items-center gap-2 rounded-[2px] px-2 text-left text-[13px] hover:bg-hover disabled:opacity-50')}
              onClick={() => {
                const cur = own?.mode === 'users' ? own.user_ids : [];
                const next = on ? cur.filter((x) => x !== u.id) : [...cur, u.id];
                set(next.length ? { mode: 'users', user_ids: next } : hasParent ? { mode: 'private' } : null);
              }}
            >
              <Avatar user={u} size={18} />
              <span className="flex-1 truncate">{u.name}</span>
              {u.kind === 'agent' && <span className="text-[11.5px] text-ink-3">agent</span>}
              <span className={cn('flex size-4 items-center justify-center rounded-[2px] border', on ? 'border-ink bg-ink text-paper' : 'border-line-2')}>{on && <svg viewBox="0 0 12 12" className="size-3"><path d="M2.5 6.2 5 8.6l4.5-5" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" /></svg>}</span>
            </button>
          );
        })}
        <p className="px-2 pt-2 pb-1 text-[11.5px] leading-snug text-ink-3">Subtasks follow this setting unless they set their own.</p>
      </Pop.Content>
    </Pop.Root>
  );
}

// ---------------------------------------------------------------- activity

function when(iso: string, timezone: string, today: string): string {
  const then = new Date(iso).getTime();
  const mins = Math.round((Date.now() - then) / 60000);
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins}m ago`;
  if (mins < 60 * 12) return `${Math.round(mins / 60)}h ago`;
  return formatDateShort(dateOfInstant(iso, timezone), today);
}

function describeEvent(e: TaskEvent, d: ReturnType<typeof useDerived>): string {
  const name = (id: unknown) => (id ? d.users.get(id as ID)?.name ?? 'someone' : 'no one');
  const data = e.data as Record<string, any>;
  switch (e.type) {
    case 'created': return data.template ? `created this from the template “${data.template}”` : data.repeats_from ? 'created this as the next in a repeating series' : 'created this';
    case 'status': return `changed the status to ${STATUS_LABEL[data.to as keyof typeof STATUS_LABEL] ?? data.to}`;
    case 'assigned': return data.to ? `assigned this to ${name(data.to)}` : 'removed the assignee';
    case 'due': return data.to ? `set the due date to ${data.to}` : 'removed the due date';
    case 'renamed': return `renamed this from “${data.from}”`;
    case 'moved': return 'moved this';
    case 'recurred': return data.next_due ? `closed this; the next one is due ${data.next_due}` : 'closed the last one in the series';
    case 'shared': return 'changed who can see this';
    case 'props': return 'changed its properties';
    case 'duplicated': return 'made this as a copy';
    case 'calendar': return 'sent this to Google Calendar';
    case 'deleted': return 'moved this to the trash';
    case 'restored': return 'restored this from the trash';
    default: return e.type;
  }
}

function Activity({ task }: { task: Task }) {
  const data = useData();
  const d = useDerived();
  const [events, setEvents] = useState<TaskEvent[] | null>(null);
  const [history, setHistory] = useState(false);
  const [draft, setDraft] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let cancelled = false;
    api.events(task.id).then((r) => !cancelled && setEvents(r.events)).catch(() => !cancelled && setEvents([]));
    return () => {
      cancelled = true;
    };
    // Reload when the task changes anywhere, so a comment from Claude shows up.
  }, [task.id, task.updated_at, task.comment_count]);

  const shown = useMemo(() => (events ?? []).filter((e) => history || e.type === 'comment'), [events, history]);

  const post = async () => {
    const body = draft.trim();
    if (!body || busy) return;
    setBusy(true);
    try {
      const r = await addComment(task.id, body);
      setEvents((list) => [...(list ?? []), r.event]);
      setDraft('');
    } catch {
      // the error toast has already been shown
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="mt-7">
      <div className="mb-2 flex h-7 items-center gap-2">
        <span className="section-title">Comments</span>
        <label className="ml-auto flex cursor-pointer items-center gap-2 text-[12px] text-ink-3">
          Show history
          <Switch checked={history} onChange={setHistory} label="Show history" />
        </label>
      </div>
      <div className="flex flex-col gap-3">
        {events === null && <div className="h-4 w-1/2 animate-[pulse-soft_1.2s_ease-in-out_infinite] rounded bg-hover" />}
        {shown.map((e) => {
          const actor = d.users.get(e.actor_id);
          return e.type === 'comment' ? (
            <div key={e.id} className="flex gap-2.5">
              <Avatar user={actor} size={24} className="mt-0.5" />
              <div className="min-w-0 flex-1">
                <div className="flex items-baseline gap-2 text-[12.5px]"><span className="font-medium">{actor?.name ?? 'Someone'}</span><span className="text-[11.5px] text-ink-3">{when(e.created_at, data.workspace.timezone, data.today)}</span></div>
                <div className="mt-0.5 text-[13.5px] leading-relaxed break-words whitespace-pre-wrap">{e.body}</div>
              </div>
            </div>
          ) : (
            <div key={e.id} className="flex items-center gap-2 pl-[5px] text-[12.5px] text-ink-3">
              <span className="size-[5px] shrink-0 rounded-full bg-line-2" />
              <span className="min-w-0 flex-1"><span className="text-ink-2">{actor?.name ?? 'Someone'}</span> {describeEvent(e, d)}</span>
              <span className="shrink-0 text-[11.5px]">{when(e.created_at, data.workspace.timezone, data.today)}</span>
            </div>
          );
        })}
        {events !== null && shown.length === 0 && <p className="text-[12.5px] text-ink-3">{history ? 'Nothing has happened yet.' : 'No comments yet.'}</p>}
      </div>
      <div className="mt-3 flex items-end gap-2">
        <Avatar user={data.me} size={24} className="mb-1" />
        <textarea
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          placeholder="Write a comment…"
          rows={1}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
              e.preventDefault();
              void post();
            }
          }}
          className="field min-h-8 flex-1 resize-none py-1.5 leading-snug"
          style={{ height: Math.min(160, 32 + (draft.split('\n').length - 1) * 19) }}
          aria-label="Comment"
        />
        <Tip label="Send" keys="⌘↵">
          <button className="btn btn-primary size-8 px-0" onClick={() => void post()} disabled={!draft.trim() || busy} aria-label="Send comment"><Send className="size-[14px]" /></button>
        </Tip>
      </div>
    </div>
  );
}
