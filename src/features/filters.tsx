// Building a filter: which field, how to compare, against what. A view is a saved filter plus how to lay it out.
import { useState, type ReactNode } from 'react';
import { ChevronDown, ListFilter, Lock, Plus, Trash2, X } from 'lucide-react';
import type { Condition, DatePreset, FieldRef, FilterGroup, FilterOp, ID, ISODate, Status } from '@shared/types';
import { DATE_PRESETS, STATUSES, STATUS_LABEL, isGroup } from '@shared/types';
import { fieldKind, fieldLabel, mergeFilters, propField, propIdOf, type FieldKind } from '@shared/filter';

/** The filters a nested view takes from the views above it, each with the name of the view it comes from. */
export type Inherited = { from: string; filter: FilterGroup }[];
import { PRESET_LABEL, formatDateShort, isISODate } from '@shared/dates';
import { useData, useDerived, type Derived } from '@/lib/store';
import { Avatar, Dot, Menu, Pop, cn } from '@/ui/kit';
import { StatusIcon } from '@/ui/status';
import { DatePanel } from '@/ui/date';
import { ComboList, type ComboItem } from '@/ui/fields';

interface OpDef { op: FilterOp; label: string; noValue?: boolean }
const EMPTY: OpDef[] = [{ op: 'is_empty', label: 'is empty', noValue: true }, { op: 'is_not_empty', label: 'is not empty', noValue: true }];
const DATE_OPS: OpDef[] = [
  { op: 'within', label: 'is within' }, { op: 'is', label: 'is' }, { op: 'before', label: 'is before' }, { op: 'after', label: 'is after' },
  { op: 'on_or_before', label: 'is on or before' }, { op: 'on_or_after', label: 'is on or after' }, ...EMPTY,
];
const OPS: Record<FieldKind, OpDef[]> = {
  text: [{ op: 'contains', label: 'contains' }, { op: 'not_contains', label: 'does not contain' }, { op: 'is', label: 'is' }, { op: 'is_not', label: 'is not' }, ...EMPTY],
  status: [{ op: 'is', label: 'is' }, { op: 'is_not', label: 'is not' }],
  date: DATE_OPS,
  instant: DATE_OPS,
  person: [{ op: 'is', label: 'is' }, { op: 'is_not', label: 'is not' }, ...EMPTY],
  bool: [{ op: 'is_true', label: 'is yes', noValue: true }, { op: 'is_false', label: 'is no', noValue: true }],
  number: [{ op: 'is', label: '=' }, { op: 'is_not', label: '≠' }, { op: 'gt', label: '>' }, { op: 'gte', label: '≥' }, { op: 'lt', label: '<' }, { op: 'lte', label: '≤' }, ...EMPTY],
  select: [{ op: 'is', label: 'is' }, { op: 'is_not', label: 'is not' }, ...EMPTY],
  multi: [{ op: 'contains', label: 'includes' }, { op: 'not_contains', label: 'does not include' }, { op: 'contains_all', label: 'includes all of' }, ...EMPTY],
  task: [{ op: 'is', label: 'is' }],
  unknown: [],
};

const BUILT_IN: FieldRef[] = ['status', 'assignee', 'due_date', 'title', 'owner', 'created_at', 'updated_at', 'completed_at', 'recurring', 'has_children', 'top_level', 'shared', 'has_notes', 'ancestor'];

const DATE_TOKENS: { value: string; label: string }[] = [
  { value: '@today', label: 'today' }, { value: '@tomorrow', label: 'tomorrow' }, { value: '@yesterday', label: 'yesterday' },
];

function defaultCondition(field: FieldRef, d: Derived): Condition {
  const kind = fieldKind(field, d.props);
  switch (kind) {
    case 'status': return { field, op: 'is', value: '@open' };
    case 'date': case 'instant': return { field, op: 'within', value: 'this_week' };
    case 'person': return { field, op: 'is', value: '@me' };
    case 'bool': return { field, op: 'is_true' };
    case 'select': return { field, op: 'is', value: d.props.get(propIdOf(field)!)?.options[0]?.id ?? null };
    case 'multi': return { field, op: 'contains', value: [] };
    case 'number': return { field, op: 'is', value: 0 };
    case 'task': return { field, op: 'is', value: null };
    default: return { field, op: 'contains', value: '' };
  }
}

/** The value part of a condition, in words. */
export function valueLabel(c: Condition, d: Derived, today: ISODate): string {
  const kind = fieldKind(c.field, d.props);
  const def = OPS[kind].find((o) => o.op === c.op);
  if (def?.noValue) return '';
  const v = c.value;
  switch (kind) {
    case 'status': return v === '@open' ? 'open' : v === '@closed' ? 'closed' : STATUS_LABEL[v as Status] ?? '…';
    case 'date': case 'instant':
      if (c.op === 'within') return (PRESET_LABEL[v as DatePreset] ?? '…').toLowerCase();
      if (typeof v === 'string' && v.startsWith('@')) return v.slice(1);
      return isISODate(v) ? formatDateShort(v, today) : '…';
    case 'person': return v === '@me' ? 'me' : v ? d.users.get(v as ID)?.name ?? 'someone' : 'no one';
    case 'select': return d.props.get(propIdOf(c.field)!)?.options.find((o) => o.id === v)?.label ?? '…';
    case 'multi': {
      const opts = d.props.get(propIdOf(c.field)!)?.options ?? [];
      const labels = (Array.isArray(v) ? v : []).map((id) => opts.find((o) => o.id === id)?.label).filter(Boolean);
      return labels.length ? labels.join(', ') : '…';
    }
    case 'task': {
      const id = Array.isArray(v) ? v[0] : v;
      return id ? `“${d.byId.get(id as ID)?.title ?? 'a task'}”` : '…';
    }
    default: return v === '' || v === undefined || v === null ? '…' : String(v);
  }
}

export function describeCondition(c: Condition, d: Derived, today: ISODate): string {
  const kind = fieldKind(c.field, d.props);
  // "is within before today" reads badly: the two open-ended ranges say "is" instead.
  const openEnded = c.op === 'within' && (c.value === 'before_today' || c.value === 'after_today');
  const op = openEnded ? 'is' : OPS[kind].find((o) => o.op === c.op)?.label ?? c.op;
  return `${fieldLabel(c.field, d.props)} ${op} ${valueLabel(c, d, today)}`.trim();
}

export const countConditions = (g: FilterGroup | null | undefined): number =>
  (g?.conditions ?? []).reduce((n, c) => n + (isGroup(c) ? countConditions(c) : 1), 0);

// ---------------------------------------------------------------- value controls

const pill = 'flex h-7 max-w-[220px] items-center gap-1.5 rounded-[2px] border border-line bg-surface px-2 text-[12.5px] hover:border-line-2';

function ValueControl({ c, onChange }: { c: Condition; onChange: (value: unknown) => void }) {
  const data = useData();
  const d = useDerived();
  const kind = fieldKind(c.field, d.props);
  const [open, setOpen] = useState(false);
  const label = valueLabel(c, d, data.today);

  if (kind === 'text' || kind === 'number') {
    return (
      <input
        defaultValue={c.value === undefined || c.value === null ? '' : String(c.value)}
        inputMode={kind === 'number' ? 'decimal' : undefined}
        placeholder={kind === 'number' ? '0' : 'text'}
        onChange={(e) => onChange(kind === 'number' ? (e.target.value === '' ? null : Number(e.target.value)) : e.target.value)}
        className="field h-7 w-[160px] text-[12.5px]"
        aria-label="Value"
      />
    );
  }

  if (kind === 'status') {
    return (
      <Menu.Root>
        <Menu.Trigger className={pill}><span className="truncate">{label}</span><ChevronDown className="size-3 text-ink-3" /></Menu.Trigger>
        <Menu.Content>
          <Menu.Check checked={c.value === '@open'} onSelect={() => onChange('@open')}>Any open status</Menu.Check>
          <Menu.Check checked={c.value === '@closed'} onSelect={() => onChange('@closed')}>Any closed status</Menu.Check>
          <Menu.Separator />
          {STATUSES.map((s) => (
            <Menu.Check key={s} checked={c.value === s} onSelect={() => onChange(s)}><StatusIcon status={s} size={15} />{STATUS_LABEL[s]}</Menu.Check>
          ))}
        </Menu.Content>
      </Menu.Root>
    );
  }

  if ((kind === 'date' || kind === 'instant') && c.op === 'within') {
    return (
      <Menu.Root>
        <Menu.Trigger className={pill}><span className="truncate">{label}</span><ChevronDown className="size-3 text-ink-3" /></Menu.Trigger>
        <Menu.Content>
          {DATE_PRESETS.map((p) => <Menu.Check key={p} checked={c.value === p} onSelect={() => onChange(p)}>{PRESET_LABEL[p]}</Menu.Check>)}
        </Menu.Content>
      </Menu.Root>
    );
  }

  let body: ReactNode = null;
  if (kind === 'date' || kind === 'instant') {
    body = (
      <div>
        <div className="flex gap-1 border-b border-line p-2">
          {DATE_TOKENS.map((t) => (
            <button key={t.value} className={cn('btn btn-sm flex-1', c.value === t.value && 'bg-active')} onClick={() => { onChange(t.value); setOpen(false); }}>{t.label}</button>
          ))}
        </div>
        <DatePanel value={isISODate(c.value) ? c.value : null} today={data.today} weekStartsOn={data.workspace.week_starts_on} onChange={(v) => onChange(v ?? '@today')} onClose={() => setOpen(false)} />
      </div>
    );
  } else if (kind === 'person') {
    const items: ComboItem[] = [
      { key: '@me', label: 'Me (whoever is looking)', icon: <Avatar user={data.me} size={18} /> },
      ...d.members.map((u) => ({ key: u.id, label: u.name, icon: <Avatar user={u} size={18} />, hint: u.kind === 'agent' ? 'agent' : undefined })),
    ];
    body = <ComboList items={items} selected={new Set([String(c.value ?? '')])} onPick={(k) => { onChange(k); setOpen(false); }} placeholder="Find a person…" />;
  } else if (kind === 'select' || kind === 'multi') {
    const def = d.props.get(propIdOf(c.field)!);
    const current = kind === 'multi' ? ((Array.isArray(c.value) ? c.value : []) as string[]) : c.value ? [String(c.value)] : [];
    const items: ComboItem[] = (def?.options ?? []).map((o) => ({ key: o.id, label: o.label, icon: <Dot color={o.color} /> }));
    body = (
      <ComboList
        items={items}
        selected={new Set(current)}
        placeholder="Find an option…"
        emptyText="This property has no options yet."
        onPick={(k) => {
          if (kind === 'multi') onChange(current.includes(k) ? current.filter((x) => x !== k) : [...current, k]);
          else {
            onChange(k);
            setOpen(false);
          }
        }}
      />
    );
  } else if (kind === 'task') {
    const items: ComboItem[] = d.tasks.filter((t) => t.child_count > 0).slice(0, 400).map((t) => ({ key: t.id, label: t.title, hint: t.depth === 0 ? undefined : `level ${t.depth + 1}` }));
    body = <ComboList items={items} width={320} selected={new Set([String(c.value ?? '')])} onPick={(k) => { onChange(k); setOpen(false); }} placeholder="Find a task with subtasks…" emptyText="No task with subtasks matches." />;
  }

  return (
    <Pop.Root open={open} onOpenChange={setOpen}>
      <Pop.Trigger className={pill}><span className="truncate">{label}</span><ChevronDown className="size-3 shrink-0 text-ink-3" /></Pop.Trigger>
      <Pop.Content>{body}</Pop.Content>
    </Pop.Root>
  );
}

function FieldMenuItems({ onPick }: { onPick: (f: FieldRef) => void }) {
  const d = useDerived();
  return (
    <>
      {d.propList.length > 0 && <Menu.Label>Properties</Menu.Label>}
      {d.propList.map((p) => <Menu.Item key={p.id} onSelect={() => onPick(propField(p.id))}>{p.name}</Menu.Item>)}
      <Menu.Label>Built in</Menu.Label>
      {BUILT_IN.map((f) => <Menu.Item key={f} onSelect={() => onPick(f)}>{fieldLabel(f, d.props)}</Menu.Item>)}
    </>
  );
}

// ---------------------------------------------------------------- the builder

function GroupEditor({ group, onChange, depth }: { group: FilterGroup; onChange: (g: FilterGroup) => void; depth: number }) {
  const d = useDerived();
  const set = (i: number, next: Condition | FilterGroup | null) => {
    const conditions = [...group.conditions];
    if (next === null) conditions.splice(i, 1);
    else conditions[i] = next;
    onChange({ ...group, conditions });
  };
  return (
    <div className={cn('flex flex-col gap-1.5', depth > 0 && 'rounded-[3px] border border-line bg-paper p-2')}>
      <div className="flex items-center gap-1.5 text-[12.5px] text-ink-2">
        <span>{depth === 0 ? 'Show tasks that match' : 'Match'}</span>
        <Menu.Root>
          <Menu.Trigger className={cn(pill, 'font-medium text-ink')}>{group.combinator === 'and' ? 'all' : 'any'}<ChevronDown className="size-3 text-ink-3" /></Menu.Trigger>
          <Menu.Content className="min-w-[220px]">
            <Menu.Check checked={group.combinator === 'and'} onSelect={() => onChange({ ...group, combinator: 'and' })}>all of these (and)</Menu.Check>
            <Menu.Check checked={group.combinator === 'or'} onSelect={() => onChange({ ...group, combinator: 'or' })}>any of these (or)</Menu.Check>
          </Menu.Content>
        </Menu.Root>
        <span>of these:</span>
        {depth > 0 && <button className="icon-btn ml-auto size-6" onClick={() => onChange({ ...group, conditions: [] })} aria-label="Remove group"><Trash2 className="size-3.5" /></button>}
      </div>

      {group.conditions.map((c, i) =>
        isGroup(c) ? (
          <GroupEditor key={i} group={c} depth={depth + 1} onChange={(g) => set(i, g.conditions.length ? g : null)} />
        ) : (
          <div key={`${i}-${c.field}`} className="flex flex-wrap items-center gap-1.5">
            <Menu.Root>
              <Menu.Trigger className={cn(pill, 'font-medium')}><span className="truncate">{fieldLabel(c.field, d.props)}</span><ChevronDown className="size-3 shrink-0 text-ink-3" /></Menu.Trigger>
              <Menu.Content><FieldMenuItems onPick={(f) => set(i, defaultCondition(f, d))} /></Menu.Content>
            </Menu.Root>
            <Menu.Root>
              <Menu.Trigger className={pill}>{OPS[fieldKind(c.field, d.props)].find((o) => o.op === c.op)?.label ?? c.op}<ChevronDown className="size-3 text-ink-3" /></Menu.Trigger>
              <Menu.Content className="min-w-[170px]">
                {OPS[fieldKind(c.field, d.props)].map((o) => (
                  <Menu.Check
                    key={o.op}
                    checked={o.op === c.op}
                    onSelect={() => {
                      const kind = fieldKind(c.field, d.props);
                      const wasWithin = c.op === 'within';
                      const next: Condition = { field: c.field, op: o.op, value: o.noValue ? undefined : c.value };
                      // "is within" takes a range name; the other date comparisons take a day. Swap the value when crossing over.
                      if ((kind === 'date' || kind === 'instant') && !o.noValue && (o.op === 'within') !== wasWithin) next.value = o.op === 'within' ? 'this_week' : '@today';
                      if (!o.noValue && next.value === undefined) next.value = defaultCondition(c.field, d).value;
                      set(i, next);
                    }}
                  >
                    {o.label}
                  </Menu.Check>
                ))}
              </Menu.Content>
            </Menu.Root>
            {!OPS[fieldKind(c.field, d.props)].find((o) => o.op === c.op)?.noValue && <ValueControl key={`${c.field}-${c.op}`} c={c} onChange={(value) => set(i, { ...c, value })} />}
            <button className="icon-btn ml-auto size-6" onClick={() => set(i, null)} aria-label="Remove condition"><X className="size-3.5" /></button>
          </div>
        ),
      )}

      <div className="flex gap-1.5 pt-0.5">
        <Menu.Root>
          <Menu.Trigger className="btn btn-ghost btn-sm text-ink-2"><Plus className="size-[14px]" />Add a condition</Menu.Trigger>
          <Menu.Content><FieldMenuItems onPick={(f) => onChange({ ...group, conditions: [...group.conditions, defaultCondition(f, d)] })} /></Menu.Content>
        </Menu.Root>
        {depth === 0 && (
          <button
            className="btn btn-ghost btn-sm text-ink-2"
            onClick={() => onChange({ ...group, conditions: [...group.conditions, { combinator: group.combinator === 'and' ? 'or' : 'and', conditions: [defaultCondition('status', d)] }] })}
          >
            <Plus className="size-[14px]" />Add a group
          </button>
        )}
      </div>
    </div>
  );
}

export function FilterButton({
  filter, onChange, disabled, inherited = [], onEditInherited,
}: {
  filter: FilterGroup; onChange: (f: FilterGroup) => void; disabled?: boolean; inherited?: Inherited;
  /** Takes the inherited conditions as edited here, which gives the view its own copy of them. */
  onEditInherited?: (edited: FilterGroup) => void;
}) {
  const d = useDerived();
  const data = useData();
  const from = inherited.filter((i) => i.filter.conditions.length > 0);
  // The count covers what the view inherits too: the pop-up is the only place a view's filter shows.
  const n = countConditions(filter) + from.reduce((sum, i) => sum + countConditions(i.filter), 0);
  return (
    <Pop.Root>
      <Pop.Trigger asChild>
        <button className={cn('btn btn-ghost btn-sm', n > 0 && 'text-ink')} disabled={disabled}>
          <ListFilter className="size-[14px]" />
          <span className="hidden sm:inline">Filter</span>
          {n > 0 && <span className="tabular rounded-full bg-ink px-1.5 py-[1px] text-[10.5px] leading-tight font-semibold text-paper">{n}</span>}
        </button>
      </Pop.Trigger>
      <Pop.Content align="end" className="w-[min(580px,calc(100vw-24px))] p-3">
        {from.length > 0 && (
          <div className="mb-3 text-[12.5px]">
            <div className="mb-1.5 flex items-start gap-1.5 text-ink-2">
              <Lock className="mt-[3px] size-3 shrink-0" />
              <span>
                From {from.map((i) => `“${i.from}”`).join(' and ')}, which this view narrows.
                {onEditInherited && <span className="text-ink-3"> Changing or removing one gives this view its own copy; later changes to the view above won’t reach it.</span>}
              </span>
            </div>
            {onEditInherited ? (
              <GroupEditor group={mergeFilters(...from.map((i) => i.filter))} onChange={onEditInherited} depth={1} />
            ) : (
              <div className="flex flex-wrap gap-1">
                {from.flatMap((i) => i.filter.conditions.map((c, k) => (
                  <span key={`${i.from}-${k}`} className="rounded-full bg-hover px-2 py-[1px] text-[12px] text-ink-2">
                    {i.filter.combinator === 'or' && k > 0 ? 'or ' : ''}
                    {isGroup(c) ? `${c.combinator === 'and' ? 'All' : 'Any'} of ${countConditions(c)} conditions` : describeCondition(c, d, data.today)}
                  </span>
                )))}
              </div>
            )}
          </div>
        )}
        <GroupEditor group={filter} onChange={onChange} depth={0} />
      </Pop.Content>
    </Pop.Root>
  );
}

