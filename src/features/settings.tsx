// Settings: the properties, the templates, API tokens for Claude and other tools, and the workspace itself. Plus the trash.
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { Bot, Check, ChevronRight, Copy, Download, FileText, Folder, FolderPlus, KeyRound, Plus, RotateCcw, Trash2, X } from 'lucide-react';
import type { ApiToken, ID, OptionColor, PropType, PropertyDef, StoredTask, Template } from '@shared/types';
import { OPTION_COLORS, PROP_TYPES } from '@shared/types';
import { describeRecurrence } from '@shared/recurrence';
import { dateOfInstant, formatDateShort } from '@shared/dates';
import { DEFAULT_APP_NAME, envPrefixOf, slugOf } from '@shared/brand';
import { api } from '@/lib/api';
import { dispatch, useAppState, useData, useDerived } from '@/lib/store';
import { clearSamples, createProperty, createTemplate, deleteProperty, deleteTemplate, purgeTask, restoreTask, updateProperty, updateTemplate } from '@/lib/actions';
import { navigate } from '@/lib/router';
import { dnd, useDropTarget } from '@/lib/dnd';
import { toast } from '@/lib/toast';
import { Avatar, Dot, EmptyState, InlineEdit, Pop, Switch, cn, confirmDialog } from '@/ui/kit';
import { PersonLabel, PersonPicker, PropEditor } from '@/ui/fields';
import { Glyph } from '@/ui/icons';
import { EmojiPicker, SidebarToggle } from './shell';
import { QuickAdd, TemplateIcon } from './new-task';

const TYPE_LABEL: Record<PropType, string> = {
  text: 'Text', number: 'Number', select: 'Select', multi_select: 'Multi-select', date: 'Date', checkbox: 'Checkbox', url: 'Link', person: 'Person',
};
const TYPE_HELP: Record<PropType, string> = {
  text: 'A line of text', number: 'A number', select: 'One option from a list', multi_select: 'Several options from a list', date: 'A day', checkbox: 'Yes or no', url: 'A web address', person: 'Someone in the workspace',
};

const SECTIONS = [
  { key: 'properties', label: 'Properties' },
  { key: 'templates', label: 'Templates' },
  { key: 'api', label: 'Agents and API' },
  { key: 'workspace', label: 'Workspace' },
];

function Page({ title, lead, children, tabs }: { title: string; lead?: ReactNode; children: ReactNode; tabs?: ReactNode }) {
  return (
    <>
      <header className="shrink-0 border-b border-line px-5 pt-3 md:px-7">
        <div className="flex h-7 items-center"><SidebarToggle /></div>
        <h1 className="display mt-0.5 text-[20px] leading-[1.3]">{title}</h1>
        {lead && <p className="mt-1 max-w-[640px] text-[13.5px] leading-relaxed text-ink-2">{lead}</p>}
        {tabs ?? <div className="h-3" />}
      </header>
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto max-w-[860px] px-5 pt-6 pb-24 md:px-7">{children}</div>
      </div>
      <QuickAdd />
    </>
  );
}

export function SettingsPage({ section }: { section: string }) {
  const current = SECTIONS.find((s) => s.key === section) ?? SECTIONS[0];
  const tabs = (
    <div className="mt-3 flex gap-5">
      {SECTIONS.map((s) => (
        <button
          key={s.key}
          onClick={() => navigate(`/settings/${s.key}`)}
          className={cn('-mb-px border-b-2 pb-2.5 text-[13.5px] transition-colors', s.key === current.key ? 'border-ink font-medium text-ink' : 'border-transparent text-ink-2 hover:text-ink')}
        >
          {s.label}
        </button>
      ))}
    </div>
  );
  return (
    <Page title="Settings" tabs={tabs}>
      {current.key === 'properties' && <PropertiesSettings />}
      {current.key === 'templates' && <TemplatesSettings />}
      {current.key === 'api' && <ApiSettings />}
      {current.key === 'workspace' && <WorkspaceSettings />}
    </Page>
  );
}

const Card = ({ children, className }: { children: ReactNode; className?: string }) => (
  <div className={cn('rounded-[8px] border border-line bg-surface', className)}>{children}</div>
);

// ---------------------------------------------------------------- properties

function PropertiesSettings() {
  const d = useDerived();
  const [name, setName] = useState('');
  const [type, setType] = useState<PropType>('select');
  const [openId, setOpenId] = useState<ID | null>(null);

  return (
    <div>
      <p className="mb-4 max-w-[640px] text-[13.5px] leading-relaxed text-ink-2">
        Properties are the metadata you put on tasks. A subtask inherits its parent's values unless it sets its own, and every view can filter, group and sort by them.
      </p>
      <Card>
        {d.propList.map((p, i) => (
          <div key={p.id} className={cn(i > 0 && 'border-t border-line')}>
            <button className="flex h-11 w-full items-center gap-3 px-3.5 text-left" onClick={() => setOpenId(openId === p.id ? null : p.id)}>
              <ChevronRight className={cn('size-[14px] text-ink-3 transition-transform', openId === p.id && 'rotate-90')} />
              <span className="text-[13.5px] font-medium">{p.name}</span>
              <span className="text-[12px] text-ink-3">{TYPE_LABEL[p.type]}</span>
              {p.options.length > 0 && (
                <span className="ml-auto hidden items-center gap-1 sm:flex">
                  {p.options.slice(0, 6).map((o) => <Dot key={o.id} color={o.color} />)}
                  <span className="ml-1 text-[12px] text-ink-3">{p.options.length} options</span>
                </span>
              )}
            </button>
            {openId === p.id && <PropertyEditor def={p} />}
          </div>
        ))}
        {d.propList.length === 0 && <div className="px-4 py-6 text-center text-[13px] text-ink-3">No properties yet. Add the first one below.</div>}
      </Card>

      <form
        className="mt-4 flex flex-wrap items-center gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          if (!name.trim()) return;
          const id = createProperty({ name: name.trim(), type });
          setName('');
          setOpenId(id);
        }}
      >
        <input className="field h-9 w-[240px]" placeholder="New property name" value={name} onChange={(e) => setName(e.target.value)} aria-label="New property name" />
        <select className="field h-9 w-auto pr-7" value={type} onChange={(e) => setType(e.target.value as PropType)} aria-label="Type">
          {PROP_TYPES.map((t) => <option key={t} value={t}>{TYPE_LABEL[t]}: {TYPE_HELP[t].toLowerCase()}</option>)}
        </select>
        <button className="btn btn-primary h-9" disabled={!name.trim()}><Plus className="size-[14px]" />Add property</button>
      </form>
    </div>
  );
}

function ColorPicker({ value, onPick }: { value: OptionColor; onPick: (c: OptionColor) => void }) {
  const [open, setOpen] = useState(false);
  return (
    <Pop.Root open={open} onOpenChange={setOpen}>
      <Pop.Trigger asChild>
        <button className="flex size-7 items-center justify-center rounded-[2px] hover:bg-hover" aria-label="Change colour"><span data-color={value} className="size-3.5 rounded-full" style={{ background: 'var(--dot)' }} /></button>
      </Pop.Trigger>
      <Pop.Content className="p-2">
        <div className="grid grid-cols-6 gap-1">
          {OPTION_COLORS.map((c) => (
            <button key={c} title={c} onClick={() => { onPick(c); setOpen(false); }} className={cn('flex size-7 items-center justify-center rounded-[2px] hover:bg-hover', c === value && 'bg-active')}>
              <span data-color={c} className="size-4 rounded-full" style={{ background: 'var(--dot)' }} />
            </button>
          ))}
        </div>
      </Pop.Content>
    </Pop.Root>
  );
}

function PropertyEditor({ def }: { def: PropertyDef }) {
  const data = useData();
  const [newOption, setNewOption] = useState('');
  const hasOptions = def.type === 'select' || def.type === 'multi_select';
  const save = (options: { id?: ID; label: string; color?: OptionColor }[]) => void updateProperty(def.id, { options }).catch(() => undefined);
  const canDelete = def.created_by === data.me.id || data.role === 'owner';
  return (
    <div className="border-t border-line bg-paper/50 px-4 py-4">
      <div className="grid gap-3 sm:grid-cols-2">
        <label className="flex flex-col gap-1">
          <span className="label">Name</span>
          <input className="field" defaultValue={def.name} onBlur={(e) => e.target.value.trim() && e.target.value.trim() !== def.name && void updateProperty(def.id, { name: e.target.value.trim() }).catch(() => undefined)} />
        </label>
        <label className="flex flex-col gap-1">
          <span className="label">What it is for (optional)</span>
          <input className="field" defaultValue={def.description} placeholder="Shown as a hint" onBlur={(e) => e.target.value !== def.description && void updateProperty(def.id, { description: e.target.value }).catch(() => undefined)} />
        </label>
      </div>
      {hasOptions && (
        <div className="mt-4">
          <div className="label mb-1">Options</div>
          <div className="flex flex-col gap-0.5">
            {def.options.map((o) => (
              <div key={o.id} className="flex items-center gap-1">
                <ColorPicker value={o.color} onPick={(color) => save(def.options.map((x) => (x.id === o.id ? { ...x, color } : x)))} />
                <input
                  className="h-7 min-w-0 flex-1 rounded-[2px] bg-transparent px-2 text-[13px] hover:bg-hover focus:bg-hover"
                  defaultValue={o.label}
                  aria-label="Option name"
                  onBlur={(e) => {
                    const label = e.target.value.trim();
                    if (label && label !== o.label) save(def.options.map((x) => (x.id === o.id ? { ...x, label } : x)));
                    else e.target.value = o.label;
                  }}
                  onKeyDown={(e) => e.key === 'Enter' && (e.target as HTMLInputElement).blur()}
                />
                <button
                  className="icon-btn size-7"
                  aria-label={`Remove ${o.label}`}
                  onClick={async () => {
                    if (await confirmDialog({ title: `Remove the option “${o.label}”?`, body: 'Tasks that have it will lose that value.', confirmLabel: 'Remove', danger: true })) save(def.options.filter((x) => x.id !== o.id));
                  }}
                >
                  <X className="size-3.5" />
                </button>
              </div>
            ))}
          </div>
          <form
            className="mt-1.5 flex gap-1.5"
            onSubmit={(e) => {
              e.preventDefault();
              if (!newOption.trim()) return;
              save([...def.options, { label: newOption.trim() }]);
              setNewOption('');
            }}
          >
            <input className="field h-8 w-[240px]" placeholder="Add an option" value={newOption} onChange={(e) => setNewOption(e.target.value)} aria-label="New option" />
            <button className="btn h-8" disabled={!newOption.trim()}>Add</button>
          </form>
        </div>
      )}
      <div className="mt-4 flex items-center justify-between border-t border-line pt-3">
        <span className="text-[12px] text-ink-3">{TYPE_LABEL[def.type]}: {TYPE_HELP[def.type].toLowerCase()}. A property keeps its type.</span>
        {canDelete && (
          <button
            className="btn btn-ghost btn-sm text-danger"
            onClick={async () => {
              if (await confirmDialog({ title: `Delete the property “${def.name}”?`, body: 'Its values come off every task and template. This cannot be undone.', confirmLabel: 'Delete property', danger: true })) deleteProperty(def.id);
            }}
          >
            <Trash2 className="size-[14px]" />Delete
          </button>
        )}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- templates

function TemplatesSettings() {
  const d = useDerived();
  const [selected, setSelected] = useState<ID | null>(null);
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});
  const data = useData();
  const current = selected ? data.templates.find((t) => t.id === selected) ?? null : null;

  const rootDrop = useDropTarget({ kind: 'template', allowInside: false, onDrop: (p) => updateTemplate(p.id, { parent_id: null }) });

  const node = (t: Template, depth: number): ReactNode => {
    const kids = d.templateChildren.get(t.id) ?? [];
    const open = !collapsed[t.id];
    return (
      <div key={t.id}>
        <TemplateRow t={t} depth={depth} selected={selected === t.id} open={open} hasKids={kids.length > 0} onSelect={() => setSelected(t.id)} onToggle={() => setCollapsed((c) => ({ ...c, [t.id]: open }))} />
        {t.kind === 'folder' && open && kids.map((k) => node(k, depth + 1))}
      </div>
    );
  };

  const add = (kind: 'folder' | 'template') => {
    const parent = current ? (current.kind === 'folder' ? current.id : current.parent_id) : null;
    const id = createTemplate({ name: kind === 'folder' ? 'New folder' : 'New template', kind, parent_id: parent, shared: true });
    setSelected(id);
  };

  return (
    <div>
      <p className="mb-4 max-w-[640px] text-[13.5px] leading-relaxed text-ink-2">
        A template is a named set of property values. Choose one when you make a task and the values are stamped on. Folders become sub-menus, so the menu can nest.
      </p>
      <div className="grid gap-4 md:grid-cols-[minmax(0,300px)_minmax(0,1fr)]">
        <div>
          <Card className="p-1.5">
            <div {...rootDrop.handlers} className={cn('min-h-10 rounded-[3px]', rootDrop.pos && 'bg-hover')}>
              {(d.templateChildren.get(null) ?? []).map((t) => node(t, 0))}
              {(d.templateChildren.get(null) ?? []).length === 0 && <div className="px-3 py-5 text-center text-[13px] text-ink-3">No templates yet.</div>}
            </div>
          </Card>
          <div className="mt-2 flex gap-2">
            <button className="btn btn-primary btn-sm" onClick={() => add('template')}><Plus className="size-[14px]" />Template</button>
            <button className="btn btn-sm" onClick={() => add('folder')}><FolderPlus className="size-[14px]" />Folder</button>
          </div>
        </div>
        <div>
          {current ? <TemplateEditor key={current.id} t={current} onDeleted={() => setSelected(null)} /> : (
            <Card className="flex min-h-[200px] items-center justify-center px-6 text-center text-[13px] text-ink-3">Pick a template to edit it, or make a new one.</Card>
          )}
        </div>
      </div>
    </div>
  );
}

function TemplateRow({ t, depth, selected, open, hasKids, onSelect, onToggle }: { t: Template; depth: number; selected: boolean; open: boolean; hasKids: boolean; onSelect: () => void; onToggle: () => void }) {
  const drop = useDropTarget({
    kind: 'template',
    allowInside: t.kind === 'folder',
    accepts: (p) => p.id !== t.id,
    onDrop: (p, pos) => {
      if (pos === 'inside') updateTemplate(p.id, { parent_id: t.id });
      else updateTemplate(p.id, { parent_id: t.parent_id, ...(pos === 'before' ? { before_id: t.id } : { after_id: t.id }) });
    },
  });
  return (
    <div
      draggable
      onDragStart={(e) => dnd.start(e, { kind: 'template', id: t.id })}
      onDragEnd={() => dnd.end()}
      {...drop.handlers}
      onClick={onSelect}
      style={{ paddingLeft: 6 + depth * 16 }}
      className={cn('flex h-[32px] cursor-pointer items-center gap-1.5 rounded-[3px] pr-2 text-[13px]', selected ? 'bg-active font-medium' : 'hover:bg-hover', drop.dropClass)}
    >
      <button className={cn('flex size-5 items-center justify-center rounded-[2px] text-ink-3 hover:bg-active', !(t.kind === 'folder' && hasKids) && 'invisible')} onClick={(e) => { e.stopPropagation(); onToggle(); }} aria-label={open ? 'Collapse' : 'Expand'}>
        <ChevronRight className={cn('size-[13px] transition-transform', open && 'rotate-90')} />
      </button>
      <span className="flex w-[18px] justify-center text-ink-2 [&>svg]:size-[15px]">{t.icon ? <Glyph value={t.icon} size={15} /> : t.kind === 'folder' ? <Folder /> : <FileText />}</span>
      <span className="min-w-0 flex-1 truncate">{t.name}</span>
      {!t.shared && <span className="text-[11.5px] text-ink-3">only you</span>}
    </div>
  );
}

function TemplateEditor({ t, onDeleted }: { t: Template; onDeleted: () => void }) {
  const data = useData();
  const d = useDerived();
  const [adding, setAdding] = useState(false);
  const canEdit = t.owner_id === data.me.id || data.role === 'owner';
  const shown = d.propList.filter((p) => p.id in t.props);
  const rest = d.propList.filter((p) => !(p.id in t.props));
  const assignee = t.defaults.assignee_id ? d.users.get(t.defaults.assignee_id) : undefined;
  const setDefaults = (patch: Template['defaults']) => updateTemplate(t.id, { defaults: { ...t.defaults, ...patch } });

  return (
    <Card className="p-4">
      <div className="flex items-center gap-2">
        <EmojiPicker value={t.icon} onPick={(icon) => updateTemplate(t.id, { icon })}>
          <button className="flex size-9 shrink-0 items-center justify-center rounded-[3px] text-[20px] hover:bg-hover [&>svg]:size-[18px] [&>svg]:text-ink-2" aria-label="Change the icon" disabled={!canEdit}><TemplateIcon t={t} /></button>
        </EmojiPicker>
        <InlineEdit value={t.name} onCommit={(name) => updateTemplate(t.id, { name })} className="min-w-0 flex-1 text-[18px] font-semibold" ariaLabel="Template name" />
      </div>
      {!canEdit && <p className="mt-2 text-[12.5px] text-ink-3">Made by {d.users.get(t.owner_id)?.name ?? 'someone else'}. Only they or the workspace owner can change it.</p>}

      <fieldset disabled={!canEdit} className="mt-3 disabled:opacity-70">
        <div className="flex items-center justify-between border-t border-line py-3 text-[13px]">
          <div><div className="font-medium">Everyone can use it</div><div className="text-[12px] text-ink-3">Off keeps it in your menu only.</div></div>
          <Switch checked={t.shared} onChange={(shared) => updateTemplate(t.id, { shared })} label="Everyone can use it" />
        </div>

        {t.kind === 'template' ? (
          <>
            <div className="border-t border-line pt-3">
              <div className="section-title mb-1.5">Stamps these properties</div>
              {shown.map((def) => (
                <div key={def.id} className="group/row flex min-h-8 items-start gap-2">
                  <div className="flex h-8 w-[112px] shrink-0 items-center truncate text-[12.5px] text-ink-3">{def.name}</div>
                  <div className="min-w-0 flex-1"><PropEditor def={def} value={t.props[def.id]} onChange={(v) => updateTemplate(t.id, { props: { [def.id]: v } })} /></div>
                  <button className="icon-btn size-6 opacity-0 group-hover/row:opacity-100 focus-visible:opacity-100" onClick={() => updateTemplate(t.id, { props_unset: [def.id] })} aria-label={`Remove ${def.name}`}><X className="size-3.5" /></button>
                </div>
              ))}
              {shown.length === 0 && <p className="pb-1 text-[12.5px] text-ink-3">Nothing yet. Add the properties this template should set.</p>}
              <Pop.Root open={adding} onOpenChange={setAdding}>
                <Pop.Trigger asChild><button className="btn btn-ghost btn-sm -ml-2 px-2 text-ink-3" disabled={rest.length === 0}><Plus className="size-[14px]" />Add a property</button></Pop.Trigger>
                <Pop.Content className="w-[240px] p-1">
                  {rest.map((p) => (
                    <button
                      key={p.id}
                      className="flex h-[30px] w-full items-center justify-between rounded-[2px] px-2 text-left text-[13px] hover:bg-hover"
                      onClick={() => {
                        // Start with a sensible first value so the row appears; the person then changes it.
                        const first = p.type === 'select' ? p.options[0]?.id : p.type === 'multi_select' ? (p.options[0] ? [p.options[0].id] : null) : p.type === 'checkbox' ? true : p.type === 'person' ? data.me.id : p.type === 'date' ? data.today : p.type === 'number' ? 0 : p.type === 'url' ? 'https://' : '…';
                        if (first === undefined || first === null) toast(`Give “${p.name}” an option first, in Properties.`);
                        else updateTemplate(t.id, { props: { [p.id]: first } });
                        setAdding(false);
                      }}
                    >
                      {p.name}<span className="text-[11.5px] text-ink-3">{TYPE_LABEL[p.type]}</span>
                    </button>
                  ))}
                </Pop.Content>
              </Pop.Root>
            </div>

            <div className="mt-3 border-t border-line pt-3">
              <div className="section-title mb-1.5">Also sets</div>
              <div className="flex min-h-8 items-center gap-2">
                <div className="w-[112px] shrink-0 text-[12.5px] text-ink-3">Title</div>
                <input className="field h-8" defaultValue={t.defaults.title ?? ''} placeholder="Leave empty to type one each time" onBlur={(e) => (e.target.value.trim() || '') !== (t.defaults.title ?? '') && setDefaults({ title: e.target.value.trim() || undefined })} aria-label="Default title" />
              </div>
              <div className="mt-1 flex min-h-8 items-center gap-2">
                <div className="w-[112px] shrink-0 text-[12.5px] text-ink-3">Assignee</div>
                <PersonPicker value={t.defaults.assignee_id ?? null} noneLabel="Nobody" onChange={(id) => setDefaults({ assignee_id: id })}>
                  <button className="btn btn-ghost btn-sm -ml-2 px-2">{assignee ? <PersonLabel user={assignee} /> : <span className="text-ink-3">Nobody</span>}</button>
                </PersonPicker>
              </div>
              <div className="mt-1 flex min-h-8 items-center gap-2">
                <div className="w-[112px] shrink-0 text-[12.5px] text-ink-3">Due</div>
                <input
                  className="field tabular h-8 w-[72px]"
                  type="number"
                  min={0}
                  defaultValue={t.defaults.due_in_days ?? ''}
                  placeholder="—"
                  aria-label="Due in days"
                  onBlur={(e) => setDefaults({ due_in_days: e.target.value === '' ? null : Math.max(0, Math.trunc(Number(e.target.value))) })}
                />
                <span className="text-[12.5px] text-ink-2">days after the task is made</span>
              </div>
              {t.defaults.recurrence && (
                <div className="mt-1 flex min-h-8 items-center gap-2">
                  <div className="w-[112px] shrink-0 text-[12.5px] text-ink-3">Repeats</div>
                  <span className="text-[13px]">{describeRecurrence(t.defaults.recurrence)}</span>
                  <button className="btn btn-ghost btn-sm text-ink-3" onClick={() => setDefaults({ recurrence: null })}>Remove</button>
                </div>
              )}
              <div className="mt-2 flex items-start gap-2">
                <div className="w-[112px] shrink-0 pt-1.5 text-[12.5px] text-ink-3">Notes</div>
                <textarea className="field min-h-[84px] font-mono text-[12.5px]" defaultValue={t.defaults.notes ?? ''} placeholder="Starting text for the notes. Markdown works." onBlur={(e) => e.target.value !== (t.defaults.notes ?? '') && setDefaults({ notes: e.target.value || undefined })} aria-label="Default notes" />
              </div>
            </div>
          </>
        ) : (
          <p className="border-t border-line pt-3 text-[13px] text-ink-2">A folder groups templates into a sub-menu. Drag templates onto it.</p>
        )}

        <div className="mt-4 flex justify-end border-t border-line pt-3">
          <button
            className="btn btn-ghost btn-sm text-danger"
            onClick={async () => {
              const ok = await confirmDialog({ title: `Delete “${t.name}”?`, body: t.kind === 'folder' ? 'Everything inside the folder is deleted too. Tasks already made are not affected.' : 'Tasks already made from it are not affected.', confirmLabel: 'Delete', danger: true });
              if (ok) {
                deleteTemplate(t.id);
                onDeleted();
              }
            }}
          >
            <Trash2 className="size-[14px]" />Delete
          </button>
        </div>
      </fieldset>
    </Card>
  );
}

// ---------------------------------------------------------------- Agents and API

function CopyBox({ text, label }: { text: string; label?: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="relative">
      <pre className="overflow-x-auto rounded-[3px] border border-line bg-paper px-3 py-2.5 pr-12 font-mono text-[12px] leading-relaxed whitespace-pre-wrap text-ink">{text}</pre>
      <button
        className="icon-btn absolute top-1.5 right-1.5 bg-surface"
        aria-label={label ?? 'Copy'}
        onClick={() => {
          void navigator.clipboard?.writeText(text);
          setCopied(true);
          window.setTimeout(() => setCopied(false), 1500);
        }}
      >
        {copied ? <Check className="size-4" /> : <Copy className="size-4" />}
      </button>
    </div>
  );
}

function ApiSettings() {
  const data = useData();
  const d = useDerived();
  const config = useAppState().config;
  const [tokens, setTokens] = useState<ApiToken[] | null>(null);
  const [name, setName] = useState('');
  const [as, setAs] = useState<string>('me');
  const [fresh, setFresh] = useState<{ token: string; as: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const origin = window.location.origin;
  const isOwner = data.role === 'owner';
  const claude = d.agents[0];
  const tokenVar = `${envPrefixOf(config?.app_name ?? DEFAULT_APP_NAME)}_TOKEN`;

  const load = () => api.tokens().then((r) => setTokens(r.tokens)).catch(() => setTokens([]));
  useEffect(() => void load(), []);

  const create = async () => {
    if (!name.trim() || busy) return;
    setBusy(true);
    try {
      const r = await api.createToken(name.trim(), as === 'me' ? undefined : as);
      setFresh({ token: r.token, as: as === 'me' ? data.me.name : d.users.get(as)?.name ?? 'the agent' });
      setName('');
      await load();
    } catch (e) {
      toast.error((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const live = (tokens ?? []).filter((t) => !t.revoked_at);
  // "today", "yesterday", "Dec 3": the relative words read better in lower case mid-sentence.
  const day = (iso: string) => {
    const label = formatDateShort(dateOfInstant(iso, data.workspace.timezone), data.today);
    return /^(Today|Tomorrow|Yesterday)$/.test(label) ? label.toLowerCase() : label;
  };

  return (
    <div className="flex flex-col gap-6">
      <div>
        <p className="max-w-[660px] text-[13.5px] leading-relaxed text-ink-2">
          Everything this app does goes through one API, so anything you can do here, Claude can do there. A token is a key to that API. It acts as one identity and sees exactly what that identity sees.
        </p>
        <div className="mt-3 grid gap-3 sm:grid-cols-2">
          <Card className="p-3.5">
            <div className="flex items-center gap-2 text-[13.5px] font-medium"><Avatar user={data.me} size={20} />A token that acts as you</div>
            <p className="mt-1.5 text-[12.5px] leading-relaxed text-ink-2">Sees and changes everything you can. Use it when Claude works on your behalf: planning your day, filing tasks, reorganizing.</p>
          </Card>
          <Card className="p-3.5">
            <div className="flex items-center gap-2 text-[13.5px] font-medium"><Avatar user={claude} size={20} />{d.agents.length > 1 ? 'A token that acts as an agent' : `A token that acts as ${claude?.name ?? 'the agent'}`}</div>
            <p className="mt-1.5 text-[12.5px] leading-relaxed text-ink-2">Sees only tasks assigned to or shared with {d.agents.length > 1 ? 'that agent' : claude?.name ?? 'the agent'}. Use it for a worker that picks up its own queue and reports back. Each agent gets its own tokens.</p>
          </Card>
        </div>
      </div>

      <div>
        <div className="section-title mb-2">Make a token</div>
        <div className="flex flex-wrap items-center gap-2">
          <input className="field h-9 w-[260px]" placeholder="What is it for? (e.g. Claude on my Mac)" value={name} onChange={(e) => setName(e.target.value)} aria-label="Token name" onKeyDown={(e) => e.key === 'Enter' && void create()} />
          <select className="field h-9 w-auto pr-7" value={as} onChange={(e) => setAs(e.target.value)} aria-label="Acts as">
            <option value="me">Acts as me</option>
            {isOwner && d.agents.map((a) => <option key={a.id} value={a.id}>Acts as {a.name}</option>)}
          </select>
          <button className="btn btn-primary h-9" onClick={() => void create()} disabled={!name.trim() || busy}><KeyRound className="size-[14px]" />Create token</button>
        </div>
        {!isOwner && <p className="mt-1.5 text-[12px] text-ink-3">Only the workspace owner can make a token for an agent.</p>}
        {fresh && (
          <Card className="mt-3 border-ink-3 p-3.5">
            <div className="text-[13.5px] font-medium">Copy this token now. It is shown once.</div>
            <p className="mt-0.5 mb-2 text-[12.5px] text-ink-2">It acts as {fresh.as}. Keep it somewhere private, such as a password manager.</p>
            <CopyBox text={fresh.token} label="Copy token" />
            <button className="btn btn-sm mt-2" onClick={() => setFresh(null)}>Done</button>
          </Card>
        )}
      </div>

      <div>
        <div className="section-title mb-2">Tokens in use</div>
        <Card>
          {tokens === null && <div className="px-4 py-4 text-[13px] text-ink-3">Loading…</div>}
          {tokens !== null && live.length === 0 && <div className="px-4 py-5 text-center text-[13px] text-ink-3">No tokens yet.</div>}
          {live.map((t, i) => {
            const who = d.users.get(t.user_id);
            return (
              <div key={t.id} className={cn('flex items-center gap-3 px-3.5 py-2.5', i > 0 && 'border-t border-line')}>
                <Avatar user={who} size={24} />
                <div className="min-w-0 flex-1">
                  <div className="truncate text-[13.5px] font-medium">{t.name}</div>
                  <div className="truncate text-[12px] text-ink-3">
                    Acts as {who?.name ?? 'someone'} · <span className="font-mono">{t.prefix}…</span> · made {day(t.created_at)}
                    {t.last_used_at ? ` · last used ${day(t.last_used_at)}` : ' · never used'}
                  </div>
                </div>
                <button
                  className="btn btn-ghost btn-sm text-danger"
                  onClick={async () => {
                    if (!(await confirmDialog({ title: `Revoke “${t.name}”?`, body: 'Anything using this token stops working at once.', confirmLabel: 'Revoke', danger: true }))) return;
                    try {
                      await api.revokeToken(t.id);
                      await load();
                    } catch (e) {
                      toast.error((e as Error).message);
                    }
                  }}
                >
                  Revoke
                </button>
              </div>
            );
          })}
        </Card>
      </div>

      <div>
        <div className="section-title mb-2">Using it</div>
        <p className="mb-2 max-w-[660px] text-[13.5px] leading-relaxed text-ink-2">
          The full guide, written for an agent to read, is at <a className="underline decoration-line-2 underline-offset-2 hover:decoration-ink" href="/api/v1/guide" target="_blank" rel="noreferrer">{origin}/api/v1/guide</a>. Two calls to try:
        </p>
        <div className="flex flex-col gap-2">
          <CopyBox text={`curl -s "${origin}/api/v1/tasks?assignee=me" \\\n  -H "Authorization: Bearer $${tokenVar}"`} />
          <CopyBox text={`curl -s -X POST "${origin}/api/v1/tasks" \\\n  -H "Authorization: Bearer $${tokenVar}" -H "Content-Type: application/json" \\\n  -d '{"title": "Draft the supplier email", "assignee_id": "Claude", "due_date": "${data.today}", "props": {"Priority": "High"}}'`} />
        </div>
        {config?.environment !== 'production' && <p className="mt-2 text-[12px] text-ink-3">This is the {config?.environment} environment. Its data is separate from production.</p>}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- workspace

function WorkspaceSettings() {
  const data = useData();
  const d = useDerived();
  const appName = useAppState().config?.app_name ?? DEFAULT_APP_NAME;
  const isOwner = data.role === 'owner';
  const [domains, setDomains] = useState(data.workspace.allowed_domains.join(', '));
  const samples = useMemo(() => data.tasks.filter((t) => t.sample && !t.deleted_at).length + data.views.filter((v) => v.sample).length + data.templates.filter((t) => t.sample).length, [data]);
  const zones = useMemo(() => {
    try {
      return (Intl as any).supportedValuesOf('timeZone') as string[];
    } catch {
      return [data.workspace.timezone];
    }
  }, [data.workspace.timezone]);
  const save = (patch: Parameters<typeof api.updateWorkspace>[0]) => void dispatch({ request: () => api.updateWorkspace(patch) }).catch(() => undefined);
  const roleOf = (id: ID) => data.workspace.members.find((m) => m.user_id === id)?.role;

  return (
    <div className="flex flex-col gap-6">
      <Card className="p-4">
        <div className="grid gap-4 sm:grid-cols-2">
          <label className="flex flex-col gap-1">
            <span className="label">Workspace name</span>
            <input className="field h-9" defaultValue={data.workspace.name} disabled={!isOwner} onBlur={(e) => e.target.value.trim() && e.target.value.trim() !== data.workspace.name && save({ name: e.target.value.trim() })} />
          </label>
          <label className="flex flex-col gap-1">
            <span className="label">Time zone</span>
            <select className="field h-9" value={data.workspace.timezone} disabled={!isOwner} onChange={(e) => save({ timezone: e.target.value })}>
              {zones.map((z) => <option key={z} value={z}>{z.replace(/_/g, ' ')}</option>)}
            </select>
          </label>
          <label className="flex flex-col gap-1">
            <span className="label">Week starts on</span>
            <select className="field h-9" value={data.workspace.week_starts_on} disabled={!isOwner} onChange={(e) => save({ week_starts_on: Number(e.target.value) as 0 | 1 })}>
              <option value={0}>Sunday</option>
              <option value={1}>Monday</option>
            </select>
          </label>
          <label className="flex flex-col gap-1">
            <span className="label">Who can sign in (Google Workspace domains)</span>
            <div className="flex gap-2">
              <input className="field h-9" value={domains} disabled={!isOwner} onChange={(e) => setDomains(e.target.value)} placeholder="company.com, other.com" />
              {isOwner && (
                <button
                  className="btn h-9"
                  disabled={domains.trim() === data.workspace.allowed_domains.join(', ')}
                  onClick={() => save({ allowed_domains: domains.split(',').map((s) => s.trim().toLowerCase().replace(/^@/, '')).filter(Boolean) })}
                >
                  Save
                </button>
              )}
            </div>
          </label>
        </div>
        {!isOwner && <p className="mt-3 text-[12.5px] text-ink-3">Only the workspace owner can change these.</p>}
      </Card>

      <div>
        <div className="section-title mb-2">People and agents</div>
        <Card>
          {d.members.map((u, i) => (
            <div key={u.id} className={cn('flex items-center gap-3 px-3.5 py-2.5', i > 0 && 'border-t border-line')}>
              <Avatar user={u} size={28} />
              <div className="min-w-0 flex-1">
                {isOwner && u.kind === 'agent' ? (
                  <InlineEdit
                    value={u.name}
                    ariaLabel={`Rename ${u.name}`}
                    className="truncate text-[13.5px] font-medium"
                    onCommit={(v) => v.trim() && v.trim() !== u.name && void dispatch({ request: () => api.renameAgent(u.id, v.trim()) }).catch(() => undefined)}
                  />
                ) : (
                  <div className="truncate text-[13.5px] font-medium">{u.name}{u.id === data.me.id && <span className="font-normal text-ink-3"> (you)</span>}</div>
                )}
                <div className="truncate text-[12px] text-ink-3">{u.kind === 'agent' ? 'Agent. Works through the API; cannot sign in.' : u.email}</div>
              </div>
              <span className="text-[12px] text-ink-3">{u.kind === 'agent' ? <span className="flex items-center gap-1"><Bot className="size-3.5" />agent</span> : roleOf(u.id)}</span>
            </div>
          ))}
          {isOwner && <AddAgent />}
        </Card>
        <p className="mt-2 text-[12.5px] text-ink-3">
          Anyone with a Google account on an allowed domain joins the first time they sign in. Their tasks are private until shared.
          {isOwner && ' An agent you add gets work the way a person does. Give it a token under Agents and API, and it works through the API with its own name.'}
        </p>
      </div>

      <div>
        <div className="section-title mb-2">Your data</div>
        <Card className="flex flex-col divide-y divide-line">
          <div className="flex items-center justify-between gap-4 px-4 py-3">
            <div><div className="text-[13.5px] font-medium">Export everything you can see</div><div className="text-[12.5px] text-ink-3">One JSON file: tasks with their notes, properties, views, templates.</div></div>
            <a className="btn" href="/api/v1/export" download={`${slugOf(appName)}-export-${data.today}.json`}><Download className="size-[14px]" />Export</a>
          </div>
          {samples > 0 && (
            <div className="flex items-center justify-between gap-4 px-4 py-3">
              <div><div className="text-[13.5px] font-medium">Remove the example content</div><div className="text-[12.5px] text-ink-3">Takes out the example tasks, views and templates. The properties stay.</div></div>
              <button
                className="btn"
                onClick={async () => {
                  if (await confirmDialog({ title: 'Remove the example content?', body: 'The example tasks, views and templates are deleted for good. Anything you made yourself is kept.', confirmLabel: 'Remove examples', danger: true })) {
                    navigate('/all');
                    void clearSamples().catch(() => undefined);
                  }
                }}
              >
                Remove examples
              </button>
            </div>
          )}
        </Card>
      </div>
    </div>
  );
}

/** The owner's row for adding an agent to the workspace. */
function AddAgent() {
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const add = async () => {
    const n = name.trim();
    if (!n || busy) return;
    setBusy(true);
    try {
      const r = await dispatch({ request: () => api.createAgent(n) });
      setName('');
      toast(`${r.agent.name} is in. Give it a token under Agents and API.`);
    } catch {
      // dispatch has shown the message.
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="flex items-center gap-3 border-t border-line px-3.5 py-2.5">
      <span className="flex size-7 shrink-0 items-center justify-center rounded-full bg-hover text-ink-3"><Bot className="size-[15px]" /></span>
      <input className="field h-8 min-w-0 flex-1" placeholder="Add an agent: its name (e.g. Ads agent)" value={name} onChange={(e) => setName(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && void add()} aria-label="New agent's name" />
      <button className="btn btn-sm" onClick={() => void add()} disabled={!name.trim() || busy}><Plus className="size-[14px]" />Add agent</button>
    </div>
  );
}

// ---------------------------------------------------------------- trash

export function TrashPage() {
  const data = useData();
  const [items, setItems] = useState<StoredTask[] | null>(null);
  const load = () => api.trash().then((r) => setItems(r.tasks)).catch(() => setItems([]));
  useEffect(() => void load(), [data.tasks.length]);

  return (
    <Page title="Trash" lead="Deleted tasks wait here with their subtasks. Restore one, or delete it for good.">
      {items === null && <div className="text-[13px] text-ink-3">Loading…</div>}
      {items !== null && items.length === 0 && <EmptyState title="The trash is empty." />}
      {items !== null && items.length > 0 && (
        <Card>
          {items.map((t, i) => (
            <div key={t.id} className={cn('flex items-center gap-3 px-3.5 py-2.5', i > 0 && 'border-t border-line')}>
              <div className="min-w-0 flex-1">
                <div className="truncate text-[13.5px]">{t.title}</div>
                <div className="text-[12px] text-ink-3">Deleted {t.deleted_at ? formatDateShort(dateOfInstant(t.deleted_at, data.workspace.timezone), data.today).toLowerCase() : ''}</div>
              </div>
              <button className="btn btn-sm" onClick={() => { restoreTask(t.id); setItems((list) => (list ?? []).filter((x) => x.id !== t.id)); }}><RotateCcw className="size-[14px]" />Restore</button>
              <button
                className="btn btn-ghost btn-sm text-danger"
                onClick={async () => {
                  if (!(await confirmDialog({ title: `Delete “${t.title}” for good?`, body: 'It and its subtasks, notes and comments cannot be brought back.', confirmLabel: 'Delete for good', danger: true }))) return;
                  try {
                    await purgeTask(t.id);
                    setItems((list) => (list ?? []).filter((x) => x.id !== t.id));
                  } catch {
                    // the error has been shown
                  }
                }}
              >
                Delete for good
              </button>
            </div>
          ))}
        </Card>
      )}
    </Page>
  );
}
