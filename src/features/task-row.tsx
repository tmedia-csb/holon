// One task as a line in a list: status, title, the fields the view shows, and the quick actions.
import { useEffect, useRef, useState, type ReactNode } from 'react';
import {
  CalendarDays, CalendarPlus, ChevronRight, Copy, CornerDownRight, Ellipsis, FileText, Lock, MessageSquare, PanelRight, Plus, Repeat, Trash2,
  User as UserIcon, Users,
} from 'lucide-react';
import type { FieldRef, ID, PropertyDef, Task } from '@shared/types';
import { MAX_TASK_DEPTH, STATUS_LABEL, isClosed } from '@shared/types';
import { propIdOf } from '@shared/filter';
import { describeRecurrence } from '@shared/recurrence';
import { dateOfInstant, formatDateShort } from '@shared/dates';
import { useData, useDerived } from '@/lib/store';
import { deleteTask, duplicateTask, moveTask, sendToCalendar, setStatus, toggleDone, updateTask } from '@/lib/actions';
import { openTask } from '@/lib/router';
import { dnd, useDropTarget } from '@/lib/dnd';
import { Avatar, Menu, Pop, Tip, cn } from '@/ui/kit';
import { StatusButton, StatusIcon, StatusMenuItems } from '@/ui/status';
import { dueLabel, isOverdue } from '@/ui/date';
import { DueEditor } from './due-editor';
import { PersonPicker, PropValueView } from '@/ui/fields';
import { requestNewTask } from './new-task';

// ---------------------------------------------------------------- shared menu

export function TaskMenuItems({ task, onAddSubtask, showOpen = true }: { task: Task; onAddSubtask?: () => void; showOpen?: boolean }) {
  const data = useData();
  const { members } = useDerived();
  const canAdmin = task.owner_id === data.me.id || data.role === 'owner';
  return (
    <>
      {showOpen && <Menu.Item onSelect={() => openTask(task.id)}><PanelRight />Open</Menu.Item>}
      {task.depth < MAX_TASK_DEPTH && (
        <Menu.Item onSelect={() => (onAddSubtask ? onAddSubtask() : requestNewTask({ parent_id: task.id }))}><CornerDownRight />Add a subtask</Menu.Item>
      )}
      <Menu.Sub>
        <Menu.SubTrigger><StatusIcon status={task.status} size={15} />Status</Menu.SubTrigger>
        <Menu.SubContent><StatusMenuItems current={task.status} onPick={(s) => void setStatus(task.id, s)} /></Menu.SubContent>
      </Menu.Sub>
      <Menu.Sub>
        <Menu.SubTrigger><UserIcon />Assign to</Menu.SubTrigger>
        <Menu.SubContent>
          <Menu.Check checked={!task.assignee_id} onSelect={() => void updateTask(task.id, { assignee_id: null })}><Avatar user={null} size={18} />Unassigned</Menu.Check>
          {members.map((u) => (
            <Menu.Check key={u.id} checked={task.assignee_id === u.id} onSelect={() => void updateTask(task.id, { assignee_id: u.id })}>
              <Avatar user={u} size={18} />{u.id === data.me.id ? `${u.name} (you)` : u.name}
            </Menu.Check>
          ))}
        </Menu.SubContent>
      </Menu.Sub>
      <Menu.Separator />
      <Menu.Item onSelect={() => void duplicateTask(task.id)}><Copy />Duplicate</Menu.Item>
      <Menu.Item onSelect={() => sendToCalendar(task)}><CalendarPlus />Send to Google Calendar</Menu.Item>
      {task.parent_id && <Menu.Item onSelect={() => moveTask(task.id, { parent_id: null })}><CornerDownRight className="rotate-180" />Move to the top level</Menu.Item>}
      {canAdmin && (
        <>
          <Menu.Separator />
          <Menu.Item danger onSelect={() => deleteTask(task.id)}><Trash2 />Move to trash</Menu.Item>
        </>
      )}
    </>
  );
}

// ---------------------------------------------------------------- field cells

/** Where a row's first column starts, before any indent for depth. */
export const ROW_PAD = 0;
const DUE_W = 86;

/** How wide a column is, by the kind of value it holds, so values line up down the list. */
export function fieldWidth(f: FieldRef, props: Map<ID, PropertyDef>): number {
  if (f === 'status') return 116;
  if (f === 'owner') return 24;
  if (f === 'created_at' || f === 'updated_at' || f === 'completed_at') return 84;
  const pid = propIdOf(f);
  const def = pid ? props.get(pid) : undefined;
  switch (def?.type) {
    case 'multi_select': return 176;
    case 'select': return 124;
    case 'person': return 112;
    case 'date': return 84;
    case 'number': return 76;
    case 'checkbox': return 108;
    default: return 132;
  }
}

export function DuePill({ task, showEmpty }: { task: Task; showEmpty?: boolean }) {
  const data = useData();
  const [open, setOpen] = useState(false);
  if (!task.due_date && !showEmpty) return null;
  const overdue = isOverdue(task.due_date, data.today) && !isClosed(task.status);
  const isToday = task.due_date === data.today && !isClosed(task.status);
  return (
    <Pop.Root open={open} onOpenChange={setOpen}>
      <Pop.Trigger asChild>
        <button
          onClick={(e) => e.stopPropagation()}
          className={cn(
            'tabular inline-flex h-[22px] shrink-0 items-center gap-1 rounded-[5px] px-1.5 text-[12.5px] whitespace-nowrap transition-colors hover:bg-active',
            !task.due_date ? 'text-ink-3 opacity-0 group-hover/row:opacity-100 focus-visible:opacity-100 data-[state=open]:opacity-100' : overdue ? 'font-medium text-danger' : isToday ? 'font-medium text-accent-text' : 'text-ink-2',
          )}
          aria-label={task.due_date ? `Due ${dueLabel(task.due_date, task.due_time, data.today)}` : 'Set a due date'}
        >
          {task.due_date ? dueLabel(task.due_date, task.due_time, data.today) : <CalendarDays className="size-[14px]" />}
        </button>
      </Pop.Trigger>
      <Pop.Content align="end" onClick={(e) => e.stopPropagation()}>
        <DueEditor task={task} onClose={() => setOpen(false)} />
      </Pop.Content>
    </Pop.Root>
  );
}

/** Who has the task: a circle for a person, a square for an agent. `withName` sets the first name before it, as a credit, where there is room. */
export function AssigneeButton({ task, showEmpty, withName }: { task: Task; showEmpty?: boolean; withName?: boolean }) {
  const { users } = useDerived();
  const user = task.assignee_id ? users.get(task.assignee_id) : undefined;
  if (!user && !showEmpty) return null;
  const label = user ? `Assigned to ${user.name}${user.kind === 'agent' ? ' (agent)' : ''}` : 'Assign';
  return (
    <PersonPicker value={task.assignee_id} noneLabel="Unassigned" onChange={(id) => void updateTask(task.id, { assignee_id: id })}>
      <button
        onClick={(e) => e.stopPropagation()}
        className={cn(
          'inline-flex h-6 max-w-full min-w-0 shrink-0 items-center gap-2 rounded-[5px] text-[12.5px] text-ink-2 transition-colors hover:text-ink',
          withName && '@[560px]:pr-1.5 @[560px]:hover:bg-active',
          !user && 'opacity-0 group-hover/row:opacity-100 focus-visible:opacity-100 data-[state=open]:opacity-100',
        )}
        aria-label={label}
      >
        <Avatar user={user ?? null} size={20} />
        {withName && user && <span className="hidden truncate @[560px]:inline">{user.name.split(' ')[0]}</span>}
      </button>
    </PersonPicker>
  );
}

/** The cells for whichever fields the view has switched on, as values that wrap. Used on board cards. */
export function RowFields({ task, fields, compact }: { task: Task; fields: FieldRef[]; compact?: boolean }) {
  const data = useData();
  const d = useDerived();
  const cells: ReactNode[] = [];
  for (const f of fields) {
    if (f === 'assignee' || f === 'due_date') continue; // these two sit at the far right, always in the same place
    const pid = propIdOf(f);
    if (pid) {
      const def = d.props.get(pid);
      if (!def) continue;
      const inherited = pid in task.inherited_from;
      const node = <PropValueView def={def} value={task.effective_props[pid]} compact={compact} />;
      cells.push(<span key={f} className={cn('inline-flex shrink-0 items-center gap-2', inherited && 'opacity-55')} title={inherited ? `${def.name}, inherited` : def.name}>{node}</span>);
    } else if (f === 'status') {
      cells.push(<span key={f} className="chip-plain">{STATUS_LABEL[task.status]}</span>);
    } else if (f === 'owner') {
      cells.push(<span key={f} className="chip-plain" title={`Created by ${d.users.get(task.owner_id)?.name ?? ''}`}><Avatar user={d.users.get(task.owner_id)} size={16} /></span>);
    } else if (f === 'created_at' || f === 'updated_at' || f === 'completed_at') {
      const iso = task[f];
      if (iso) cells.push(<span key={f} className="chip-plain tabular" title={f.replace('_at', '')}>{formatDateShort(dateOfInstant(iso, data.workspace.timezone), data.today)}</span>);
    }
  }
  return <>{cells}</>;
}

/** The same fields as fixed-width cells, so they line up as columns down a list. An empty cell keeps its place. */
export function RowCells({ task, fields }: { task: Task; fields: FieldRef[] }) {
  const data = useData();
  const d = useDerived();
  return (
    <>
      {fields.map((f) => {
        if (f === 'assignee' || f === 'due_date') return null;
        let node: ReactNode = null;
        let dim = false;
        let title: string | undefined;
        const pid = propIdOf(f);
        if (pid) {
          const def = d.props.get(pid);
          if (!def) return null;
          dim = pid in task.inherited_from;
          title = dim ? `${def.name}, inherited` : def.name;
          node = <PropValueView def={def} value={task.effective_props[pid]} compact />;
        } else if (f === 'status') {
          node = <span className="truncate text-[12.5px] text-ink-2">{STATUS_LABEL[task.status]}</span>;
        } else if (f === 'owner') {
          node = <Avatar user={d.users.get(task.owner_id)} size={18} />;
        } else if (f === 'created_at' || f === 'updated_at' || f === 'completed_at') {
          const iso = task[f];
          if (iso) node = <span className="tabular text-[12.5px] whitespace-nowrap text-ink-2">{formatDateShort(dateOfInstant(iso, data.workspace.timezone), data.today)}</span>;
        }
        return (
          <span key={f} style={{ width: fieldWidth(f, d.props) }} title={title} className={cn('flex shrink-0 items-center gap-2.5 overflow-hidden [&_.chip]:min-w-0 [&_.chip]:shrink', dim && 'opacity-55')}>
            {node}
          </span>
        );
      })}
    </>
  );
}

export function RowBadges({ task }: { task: Task }) {
  const done = task.child_count - task.open_child_count;
  return (
    <span className="flex shrink-0 items-center gap-2 text-ink-3">
      {task.child_count > 0 && <span className="tabular text-[12px]" title={`${done} of ${task.child_count} subtasks closed`}>{done}/{task.child_count}</span>}
      {task.recurrence && <Tip label={describeRecurrence(task.recurrence)}><Repeat className="size-[13px]" /></Tip>}
      {task.notes_length > 0 && <Tip label="Has notes"><FileText className="size-[13px]" /></Tip>}
      {task.comment_count > 0 && <span className="tabular flex items-center gap-0.5 text-[12px]" title={task.comment_count === 1 ? '1 comment' : `${task.comment_count} comments`}><MessageSquare className="size-[12px]" />{task.comment_count}</span>}
      {/* Only where sharing is set, not on every subtask that follows it: the mark says "this is where it is shared from". */}
      {(task.sharing ? task.sharing.mode !== 'private' : !!task.ctx && task.effective_sharing.mode !== 'private') && (
        <Tip label={task.effective_sharing.mode === 'workspace' ? 'Shared with the workspace' : 'Shared'}><Users className="size-[13px]" /></Tip>
      )}
    </span>
  );
}

// ---------------------------------------------------------------- inline add

export function InlineAdd({ level, placeholder = 'New task', onSubmit, onCancel, autoFocus = true }: { level: number; placeholder?: string; onSubmit: (title: string) => void; onCancel?: () => void; autoFocus?: boolean }) {
  const [value, setValue] = useState('');
  const ref = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (autoFocus) ref.current?.focus();
  }, [autoFocus]);
  return (
    <div className="flex h-[38px] items-center gap-2 border-b border-line pr-2" style={{ paddingLeft: ROW_PAD + 30 + level * 22 }}>
      <Plus className="size-[15px] shrink-0 text-ink-3" />
      <input
        ref={ref}
        value={value}
        onChange={(e) => setValue(e.target.value)}
        placeholder={placeholder}
        aria-label={placeholder}
        onKeyDown={(e) => {
          if (e.key === 'Enter') {
            e.preventDefault();
            const title = value.trim();
            if (title) {
              onSubmit(title);
              setValue('');
            }
          } else if (e.key === 'Escape') {
            e.preventDefault();
            setValue('');
            onCancel?.();
            ref.current?.blur();
          }
        }}
        onBlur={() => !value.trim() && onCancel?.()}
        className="h-full min-w-0 flex-1 bg-transparent text-[14px] outline-none"
      />
      {value && <span className="text-[11.5px] text-ink-3"><span className="kbd">↵</span> to add</span>}
    </div>
  );
}

// ---------------------------------------------------------------- the row

export interface RowProps {
  task: Task;
  level: number;
  /** An ancestor shown only to give its children a place; it does not itself match the view. */
  context?: boolean;
  hasKids: boolean;
  expanded: boolean;
  onToggle: () => void;
  fields: FieldRef[];
  onAddChild: () => void;
  active?: boolean;
  draggable?: boolean;
  showPath?: boolean;
}

const focusRow = (id: ID) => requestAnimationFrame(() => (document.querySelector(`[data-task-row="${id}"]`) as HTMLElement | null)?.focus());

export function TaskRow({ task, level, context, hasKids, expanded, onToggle, fields, onAddChild, active, draggable = true, showPath }: RowProps) {
  const d = useDerived();
  const [menuOpen, setMenuOpen] = useState(false);
  const closed = isClosed(task.status);

  const drop = useDropTarget({
    kind: 'task',
    accepts: (p, pos) => {
      if (p.id === task.id) return false;
      const dragged = d.byId.get(p.id);
      if (!dragged) return false;
      if (task.path.some((x) => x.id === p.id)) return false; // not into its own subtree
      return pos === 'inside' ? task.depth < MAX_TASK_DEPTH : true;
    },
    onDrop: (p, pos) => {
      if (pos === 'inside') {
        moveTask(p.id, { parent_id: task.id });
        if (!expanded) onToggle();
      } else {
        const parentVisible = task.parent_id && d.byId.has(task.parent_id) ? task.parent_id : null;
        moveTask(p.id, { parent_id: parentVisible, ...(pos === 'before' ? { before_id: task.id } : { after_id: task.id }) });
      }
    },
  });

  const onKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.target !== e.currentTarget) return;
    const rows = () => Array.from(document.querySelectorAll<HTMLElement>('[data-task-row]'));
    const move = (delta: number) => {
      const list = rows();
      const i = list.indexOf(e.currentTarget);
      list[Math.max(0, Math.min(list.length - 1, i + delta))]?.focus();
    };
    switch (e.key) {
      case 'ArrowDown': e.preventDefault(); move(1); break;
      case 'ArrowUp': e.preventDefault(); move(-1); break;
      case 'ArrowRight': if (hasKids && !expanded) { e.preventDefault(); onToggle(); } break;
      case 'ArrowLeft': if (hasKids && expanded) { e.preventDefault(); onToggle(); } break;
      case 'Enter': e.preventDefault(); openTask(task.id); break;
      case ' ': e.preventDefault(); void toggleDone(task); break;
      case 'Tab': {
        const siblings = d.children.get(task.parent_id && d.byId.has(task.parent_id) ? task.parent_id : null) ?? [];
        const i = siblings.findIndex((s) => s.id === task.id);
        if (e.shiftKey) {
          const parent = task.parent_id ? d.byId.get(task.parent_id) : undefined;
          if (!parent) return;
          e.preventDefault();
          moveTask(task.id, { parent_id: parent.parent_id && d.byId.has(parent.parent_id) ? parent.parent_id : null, after_id: parent.id });
          focusRow(task.id);
        } else if (i > 0) {
          e.preventDefault();
          moveTask(task.id, { parent_id: siblings[i - 1].id });
          focusRow(task.id);
        }
        break;
      }
    }
  };

  const path = showPath && task.path.length > 0 ? task.path.map((p) => p.title ?? 'Private').join(' › ') : null;
  const hiddenParent = !!task.ctx;

  return (
    <div
      data-task-row={task.id}
      tabIndex={0}
      role="row"
      aria-label={task.title}
      draggable={draggable}
      onDragStart={(e) => dnd.start(e, { kind: 'task', id: task.id })}
      onDragEnd={() => dnd.end()}
      {...drop.handlers}
      onClick={() => openTask(task.id)}
      onKeyDown={onKeyDown}
      style={{ paddingLeft: ROW_PAD + level * 22 }}
      className={cn(
        'group/row relative flex h-[38px] cursor-default items-center gap-1.5 border-b border-line transition-colors outline-none',
        'hover:bg-hover focus-visible:bg-hover focus-visible:shadow-[inset_0_0_0_1.5px_var(--line-2)]',
        active && 'bg-active hover:bg-active',
        drop.dropClass,
      )}
    >
      <button
        tabIndex={-1}
        onClick={(e) => {
          e.stopPropagation();
          onToggle();
        }}
        className={cn('flex size-5 shrink-0 items-center justify-center rounded-[4px] text-ink-3 hover:bg-active hover:text-ink', !hasKids && 'invisible')}
        aria-label={expanded ? 'Collapse subtasks' : 'Expand subtasks'}
      >
        <ChevronRight className={cn('size-[14px] transition-transform duration-150', expanded && 'rotate-90')} />
      </button>

      <StatusButton task={task} />

      <div className="flex min-w-0 shrink items-center gap-2.5">
        <span className={cn('truncate text-[14px]', closed && 'text-ink-3 line-through decoration-ink-3/50', context && !closed && 'text-ink-2')}>{task.title}</span>
        {hiddenParent && <Tip label="Inside a task you cannot see"><Lock className="size-[12px] shrink-0 text-ink-3" /></Tip>}
        {path && <span className="hidden min-w-0 shrink-[999] truncate text-[12.5px] text-ink-3 @[700px]:inline">{path}</span>}
        <RowBadges task={task} />
      </div>

      <span className="flex-1" />

      {/* Fixed-width cells, so every field lines up down the list whether or not a row has a value. */}
      <div className="flex shrink-0 items-center gap-4">
        <div className="hidden items-center gap-4 @[860px]:flex">
          <RowCells task={task} fields={fields} />
        </div>
        {fields.includes('due_date') && <span className="flex shrink-0 justify-end" style={{ width: DUE_W }}><DuePill task={task} showEmpty /></span>}
        {fields.includes('assignee') && <span className="flex w-[20px] shrink-0 @[560px]:w-[112px]"><AssigneeButton task={task} showEmpty withName /></span>}
      </div>

      <div className="flex shrink-0 items-center justify-end @[560px]:w-[52px]" onClick={(e) => e.stopPropagation()}>
        <div className={cn('items-center', menuOpen ? 'flex' : 'hidden group-hover/row:flex group-focus-within/row:flex')}>
          {task.depth < MAX_TASK_DEPTH && (
            <Tip label="Add a subtask">
              <button tabIndex={-1} className="icon-btn size-6" onClick={onAddChild} aria-label="Add a subtask"><Plus className="size-[14px]" /></button>
            </Tip>
          )}
          <Menu.Root open={menuOpen} onOpenChange={setMenuOpen}>
            <Menu.Trigger tabIndex={-1} className="icon-btn size-6" aria-label="Task options"><Ellipsis className="size-[15px]" /></Menu.Trigger>
            <Menu.Content align="end"><TaskMenuItems task={task} onAddSubtask={onAddChild} /></Menu.Content>
          </Menu.Root>
        </div>
      </div>
    </div>
  );
}
