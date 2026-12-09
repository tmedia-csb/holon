// Making a task: the quick-add dialog (N), and the nested template menu used wherever a task can be created.
import { Glyph } from '@/ui/icons';
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { CalendarDays, CornerDownRight, FileText, Folder, LayoutTemplate, Settings2, User as UserIcon, X } from 'lucide-react';
import type { ID, ISODate, Template } from '@shared/types';
import type { CreateTaskInput } from '@shared/ops';
import { useData, useDerived } from '@/lib/store';
import { createTask } from '@/lib/actions';
import { navigate, openTask } from '@/lib/router';
import { toast } from '@/lib/toast';
import { Menu, Modal, Pop, cn } from '@/ui/kit';
import { DatePanel, dueLabel } from '@/ui/date';
import { PersonLabel, PersonPicker, PropValueView } from '@/ui/fields';

export interface NewTaskRequest {
  template_id?: ID | null;
  parent_id?: ID | null;
}

const listeners = new Set<(r: NewTaskRequest) => void>();
/** Opens the quick-add dialog from anywhere. */
export function requestNewTask(req: NewTaskRequest = {}) {
  listeners.forEach((l) => l(req));
}

type ViewDefaults = CreateTaskInput & { props: Record<string, unknown> };
let viewDefaults: () => ViewDefaults = () => ({ props: {} });
let viewName: string | null = null;
/** The page on screen says what a new task needs in order to show up there. */
export function setViewDefaults(fn: (() => ViewDefaults) | null, name: string | null = null) {
  viewDefaults = fn ?? (() => ({ props: {} }));
  viewName = name;
}
export const currentViewDefaults = () => viewDefaults();

/**
 * Combines what the view implies with what a template stamps. A template the person chose wins over
 * what the view merely implies; what they set by hand wins over both.
 */
export function mergeDefaults(view: ViewDefaults, template: Template | null, explicit: CreateTaskInput): CreateTaskInput {
  const out: CreateTaskInput = { ...explicit };
  const tplProps = template?.props ?? {};
  const props: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(view.props)) if (!(k in tplProps)) props[k] = v;
  out.props = { ...props, ...(explicit.props ?? {}) };
  const d = template?.defaults ?? {};
  if (out.assignee_id === undefined && d.assignee_id === undefined && view.assignee_id !== undefined) out.assignee_id = view.assignee_id;
  if (out.status === undefined && d.status === undefined && view.status !== undefined) out.status = view.status;
  if (out.due_date === undefined && d.due_in_days === undefined && view.due_date !== undefined) out.due_date = view.due_date;
  if (out.parent_id === undefined && view.parent_id !== undefined) out.parent_id = view.parent_id;
  if (template) out.template_id = template.id;
  return out;
}

// ---------------------------------------------------------------- template menu

export function TemplateIcon({ t }: { t: Template }) {
  if (t.icon) return <Glyph value={t.icon} size={15} />;
  return t.kind === 'folder' ? <Folder /> : <FileText />;
}

/** The nested pull-down of templates. Folders open as sub-menus. */
export function TemplateMenuItems({ onPick, selected }: { onPick: (t: Template | null) => void; selected?: ID | null }) {
  const d = useDerived();
  const render = (parent: ID | null): ReactNode => {
    const list = d.templateChildren.get(parent) ?? [];
    if (parent && list.length === 0) return <div className="px-2 py-2 text-[12.5px] text-ink-3">This folder is empty.</div>;
    return list.map((t) =>
      t.kind === 'folder' ? (
        <Menu.Sub key={t.id}>
          <Menu.SubTrigger><TemplateIcon t={t} />{t.name}</Menu.SubTrigger>
          <Menu.SubContent>{render(t.id)}</Menu.SubContent>
        </Menu.Sub>
      ) : (
        <Menu.Check key={t.id} checked={selected === t.id} onSelect={() => onPick(t)}>
          <TemplateIcon t={t} />{t.name}
        </Menu.Check>
      ),
    );
  };
  const top = d.templateChildren.get(null) ?? [];
  return (
    <>
      <Menu.Label>Start from a template</Menu.Label>
      {top.length === 0 && <div className="px-2 pb-2 text-[12.5px] leading-snug text-ink-3">No templates yet. A template stamps a set of property values onto a new task.</div>}
      {render(null)}
      {selected && (
        <>
          <Menu.Separator />
          <Menu.Item onSelect={() => onPick(null)}><X />No template</Menu.Item>
        </>
      )}
      <Menu.Separator />
      <Menu.Item onSelect={() => navigate('/settings/templates')}><Settings2 />Manage templates</Menu.Item>
    </>
  );
}

// ---------------------------------------------------------------- quick add

export function QuickAdd() {
  const data = useData();
  const d = useDerived();
  const [open, setOpen] = useState(false);
  const [title, setTitle] = useState('');
  const [templateId, setTemplateId] = useState<ID | null>(null);
  const [parentId, setParentId] = useState<ID | null>(null);
  const [due, setDue] = useState<ISODate | null | undefined>(undefined);
  const [assignee, setAssignee] = useState<ID | null | undefined>(undefined);
  const [dueOpen, setDueOpen] = useState(false);
  const input = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const on = (r: NewTaskRequest) => {
      setTitle('');
      setTemplateId(r.template_id ?? null);
      setParentId(r.parent_id ?? null);
      setDue(undefined);
      setAssignee(undefined);
      setOpen(true);
    };
    listeners.add(on);
    return () => void listeners.delete(on);
  }, []);

  const template = templateId ? data.templates.find((t) => t.id === templateId) ?? null : null;
  const parent = parentId ? d.byId.get(parentId) : undefined;

  // What the task will be given, for the preview line.
  const preview = useMemo(() => {
    const view = parentId ? { props: {} } : currentViewDefaults();
    const merged = mergeDefaults(view, template, {});
    const props: Record<string, unknown> = { ...(template?.props ?? {}), ...(merged.props ?? {}) };
    const assigneeId = assignee !== undefined ? assignee : template?.defaults.assignee_id !== undefined ? template.defaults.assignee_id : merged.assignee_id ?? null;
    const dueDate = due !== undefined ? due : merged.due_date ?? null;
    return { props, assigneeId, dueDate, dueFromTemplate: due === undefined && typeof template?.defaults.due_in_days === 'number' ? template.defaults.due_in_days : null };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [template, parentId, assignee, due, open]);

  const submit = (thenOpen: boolean) => {
    const text = title.trim() || template?.defaults.title || '';
    if (!text) {
      input.current?.focus();
      return;
    }
    const explicit: CreateTaskInput = { title: title.trim() || undefined };
    if (due !== undefined) explicit.due_date = due;
    if (assignee !== undefined) explicit.assignee_id = assignee;
    if (parentId) explicit.parent_id = parentId;
    const body = mergeDefaults(parentId ? { props: {} } : currentViewDefaults(), template, explicit);
    const id = createTask(body);
    setOpen(false);
    if (thenOpen) openTask(id);
    else toast(`Added “${text}”.`, { action: { label: 'Open', onClick: () => openTask(id) } });
  };

  const stamped = Object.entries(preview.props).filter(([id]) => d.props.has(id));

  return (
    <Modal open={open} onOpenChange={setOpen} title={parent ? 'New subtask' : 'New task'} width={560}>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          submit(false);
        }}
      >
        {parent && (
          <div className="mb-2 flex items-center gap-1.5 text-[12.5px] text-ink-2">
            <CornerDownRight className="size-3.5" />
            <span className="truncate">Inside “{parent.title}”</span>
          </div>
        )}
        <input
          ref={input}
          autoFocus
          value={title}
          onChange={(e) => setTitle(e.target.value)}
          placeholder={template?.defaults.title || 'What needs doing?'}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
              e.preventDefault();
              submit(true);
            }
          }}
          className="w-full bg-transparent text-[19px] leading-snug font-medium outline-none placeholder:font-normal"
          aria-label="Task title"
        />

        <div className="mt-4 flex flex-wrap items-center gap-1.5">
          <Menu.Root>
            <Menu.Trigger type="button" className={cn('btn btn-sm [&>svg]:size-[14px] [&>svg]:text-ink-2', template && 'border-ink-3')}>
              {template ? <TemplateIcon t={template} /> : <LayoutTemplate className="size-[14px] text-ink-2" />}
              {template ? template.name : 'Template'}
            </Menu.Trigger>
            <Menu.Content className="min-w-[230px]">
              <TemplateMenuItems selected={templateId} onPick={(t) => setTemplateId(t?.id ?? null)} />
            </Menu.Content>
          </Menu.Root>

          <Pop.Root open={dueOpen} onOpenChange={setDueOpen}>
            <Pop.Trigger asChild>
              <button type="button" className="btn btn-sm">
                <CalendarDays className="size-[14px] text-ink-2" />
                {preview.dueDate ? dueLabel(preview.dueDate, null, data.today) : preview.dueFromTemplate !== null ? `In ${preview.dueFromTemplate} days` : 'Due date'}
              </button>
            </Pop.Trigger>
            <Pop.Content>
              <DatePanel value={preview.dueDate} today={data.today} weekStartsOn={data.workspace.week_starts_on} onChange={(v) => setDue(v)} onClose={() => setDueOpen(false)} />
            </Pop.Content>
          </Pop.Root>

          <PersonPicker value={preview.assigneeId} onChange={(id) => setAssignee(id)} noneLabel="Unassigned">
            <button type="button" className="btn btn-sm">
              {preview.assigneeId ? <PersonLabel user={d.users.get(preview.assigneeId)} size={16} short /> : <><UserIcon className="size-[14px] text-ink-2" />Assignee</>}
            </button>
          </PersonPicker>
        </div>

        {stamped.length > 0 && (
          <div className="mt-3 flex flex-wrap items-center gap-1.5 rounded-[3px] bg-hover px-2.5 py-2">
            <span className="text-[12px] text-ink-3">{template ? 'Will be set:' : viewName ? `From “${viewName}”:` : 'Will be set:'}</span>
            {stamped.map(([id, value]) => {
              const def = d.props.get(id)!;
              // A value may still be an option label here (straight from a template); show the option it names.
              const v = def.type === 'select' && typeof value === 'string' ? def.options.find((o) => o.id === value || o.label === value)?.id ?? null
                : def.type === 'multi_select' && Array.isArray(value) ? value.map((x) => def.options.find((o) => o.id === x || o.label === x)?.id).filter(Boolean) as string[]
                : (value as any);
              return <PropValueView key={id} def={def} value={v} />;
            })}
          </div>
        )}

        <div className="mt-5 flex items-center justify-between">
          <span className="text-[12px] text-ink-3"><span className="kbd">⌘</span> <span className="kbd">↵</span> to create and open</span>
          <div className="flex gap-2">
            <button type="button" className="btn" onClick={() => setOpen(false)}>Cancel</button>
            <button type="submit" className="btn btn-primary">Create task</button>
          </div>
        </div>
      </form>
    </Modal>
  );
}
