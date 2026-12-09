// Pickers and editors for the kinds of value a task can hold.
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Check, ExternalLink, Plus, X } from 'lucide-react';
import type { ID, ISODate, PropValue, PropertyDef, User } from '@shared/types';
import { useData, useDerived } from '@/lib/store';
import { updateProperty } from '@/lib/actions';
import { Avatar, Chip, Dot, Pop, Switch, cn } from './kit';
import { DatePanel, dueLabel } from './date';

/** Links people may click: web, email and phone. */
const SAFE_LINK = /^(https?:\/\/|mailto:|tel:)/i;

// ---------------------------------------------------------------- searchable list

export interface ComboItem {
  key: string;
  label: string;
  icon?: ReactNode;
  hint?: string;
}

export function ComboList({
  items, selected, onPick, placeholder = 'Search…', onCreate, createLabel = 'Create', emptyText = 'Nothing matches.', width = 240,
}: {
  items: ComboItem[];
  selected?: Set<string>;
  onPick: (key: string) => void;
  placeholder?: string;
  onCreate?: (label: string) => void;
  createLabel?: string;
  emptyText?: string;
  width?: number;
}) {
  const [q, setQ] = useState('');
  const [active, setActive] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const filtered = useMemo(() => {
    const s = q.trim().toLowerCase();
    return s ? items.filter((i) => i.label.toLowerCase().includes(s)) : items;
  }, [items, q]);
  const exact = filtered.some((i) => i.label.toLowerCase() === q.trim().toLowerCase());
  const canCreate = !!onCreate && q.trim().length > 0 && !exact;
  const count = filtered.length + (canCreate ? 1 : 0);

  useEffect(() => setActive(0), [q]);
  useEffect(() => {
    const t = window.setTimeout(() => inputRef.current?.focus(), 10);
    return () => window.clearTimeout(t);
  }, []);

  const choose = (index: number) => {
    if (index < filtered.length) onPick(filtered[index].key);
    else if (canCreate) {
      onCreate!(q.trim());
      setQ('');
    }
  };

  return (
    <div style={{ width }} className="flex max-h-[320px] flex-col">
      <div className="border-b border-line p-1.5">
        <input
          ref={inputRef}
          value={q}
          onChange={(e) => setQ(e.target.value)}
          placeholder={placeholder}
          className="h-7 w-full bg-transparent px-1.5 text-[13px] outline-none"
          onKeyDown={(e) => {
            if (e.key === 'ArrowDown') {
              e.preventDefault();
              setActive((a) => Math.min(count - 1, a + 1));
            } else if (e.key === 'ArrowUp') {
              e.preventDefault();
              setActive((a) => Math.max(0, a - 1));
            } else if (e.key === 'Enter') {
              e.preventDefault();
              if (count > 0) choose(active);
            }
          }}
        />
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto p-1">
        {filtered.map((item, i) => (
          <button
            key={item.key}
            type="button"
            onMouseEnter={() => setActive(i)}
            onClick={() => choose(i)}
            className={cn('flex h-[30px] w-full items-center gap-2 rounded-[2px] px-2 text-left text-[13px]', i === active && 'bg-hover')}
          >
            {item.icon}
            <span className="min-w-0 flex-1 truncate">{item.label}</span>
            {item.hint && <span className="text-[11.5px] text-ink-3">{item.hint}</span>}
            {selected?.has(item.key) && <Check className="size-[14px] shrink-0" />}
          </button>
        ))}
        {canCreate && (
          <button
            type="button"
            onMouseEnter={() => setActive(filtered.length)}
            onClick={() => choose(filtered.length)}
            className={cn('flex h-[30px] w-full items-center gap-2 rounded-[2px] px-2 text-left text-[13px]', active === filtered.length && 'bg-hover')}
          >
            <Plus className="size-[14px] text-ink-2" />
            <span className="truncate">{createLabel} “{q.trim()}”</span>
          </button>
        )}
        {count === 0 && <div className="px-2 py-3 text-center text-[12.5px] text-ink-3">{emptyText}</div>}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- people

export function PersonList({ value, onPick, noneLabel = 'No one' }: { value: ID | null; onPick: (id: ID | null) => void; noneLabel?: string | null }) {
  const { members } = useDerived();
  const me = useData().me.id;
  const items: ComboItem[] = [
    ...(noneLabel ? [{ key: '', label: noneLabel, icon: <Avatar user={null} size={18} /> }] : []),
    ...members.map((u) => ({
      key: u.id,
      label: u.id === me ? `${u.name} (you)` : u.name,
      icon: <Avatar user={u} size={18} />,
      hint: u.kind === 'agent' ? 'agent' : undefined,
    })),
  ];
  return <ComboList items={items} selected={new Set([value ?? ''])} onPick={(k) => onPick(k || null)} placeholder="Find a person…" />;
}

export function PersonPicker({ value, onChange, children, noneLabel }: { value: ID | null; onChange: (id: ID | null) => void; children: ReactNode; noneLabel?: string | null }) {
  const [open, setOpen] = useState(false);
  return (
    <Pop.Root open={open} onOpenChange={setOpen}>
      <Pop.Trigger asChild>{children}</Pop.Trigger>
      <Pop.Content onClick={(e) => e.stopPropagation()}>
        <PersonList
          value={value}
          noneLabel={noneLabel}
          onPick={(id) => {
            onChange(id);
            setOpen(false);
          }}
        />
      </Pop.Content>
    </Pop.Root>
  );
}

export function PersonLabel({ user, size = 18, short }: { user: User | undefined; size?: number; short?: boolean }) {
  if (!user) return <span className="text-ink-3">No one</span>;
  return (
    <span className="inline-flex min-w-0 items-center gap-1.5">
      <Avatar user={user} size={size} />
      <span className="truncate">{short ? user.name.split(' ')[0] : user.name}</span>
    </span>
  );
}

// ---------------------------------------------------------------- options (select, multi-select)

export function OptionList({ def, value, multi, onChange, onDone }: { def: PropertyDef; value: string[]; multi: boolean; onChange: (next: string[]) => void; onDone?: () => void }) {
  const items: ComboItem[] = def.options.map((o) => ({ key: o.id, label: o.label, icon: <Dot color={o.color} /> }));
  return (
    <ComboList
      items={items}
      selected={new Set(value)}
      placeholder={`Find or add ${def.name.toLowerCase()}…`}
      createLabel="Add"
      emptyText="No options yet. Type to add one."
      onPick={(key) => {
        if (multi) onChange(value.includes(key) ? value.filter((v) => v !== key) : [...value, key]);
        else {
          onChange(value[0] === key ? [] : [key]);
          onDone?.();
        }
      }}
      onCreate={(label) => {
        // The new option is added to the property, then chosen by its label (the API accepts a label for an option).
        void updateProperty(def.id, { options: [...def.options, { label }] }).catch(() => undefined);
        onChange(multi ? [...value, label] : [label]);
        if (!multi) onDone?.();
      }}
    />
  );
}

export function OptionChips({ def, value, max = 3 }: { def: PropertyDef; value: PropValue; max?: number }) {
  const ids = Array.isArray(value) ? value : typeof value === 'string' ? [value] : [];
  const opts = ids.map((id) => def.options.find((o) => o.id === id)).filter(Boolean) as PropertyDef['options'];
  if (!opts.length) return null;
  return (
    <>
      {opts.slice(0, max).map((o) => <Chip key={o.id} color={o.color}>{o.label}</Chip>)}
      {opts.length > max && <span className="chip-plain">+{opts.length - max}</span>}
    </>
  );
}

// ---------------------------------------------------------------- one value, shown

/** How a property value appears on a task row or a card. Returns null when there is nothing to show. */
export function PropValueView({ def, value, compact }: { def: PropertyDef; value: PropValue | undefined; compact?: boolean }) {
  const { users } = useDerived();
  const today = useData().today;
  if (value === null || value === undefined || value === '' || (Array.isArray(value) && !value.length)) return null;
  switch (def.type) {
    case 'select':
    case 'multi_select':
      return <OptionChips def={def} value={value} max={compact ? 2 : 4} />;
    case 'person': {
      const u = users.get(value as ID);
      return u ? <span className="chip-plain" title={`${def.name}: ${u.name}`}><Avatar user={u} size={16} />{!compact && <span className="max-w-[90px] truncate">{u.name.split(' ')[0]}</span>}</span> : null;
    }
    case 'date':
      return <span className="chip-plain tabular" title={def.name}>{dueLabel(value as ISODate, null, today)}</span>;
    case 'checkbox':
      return value === true ? <span className="chip-plain" title={def.name}><Check className="size-3.5" />{def.name}</span> : null;
    case 'number':
      return <span className="chip-plain tabular" title={def.name}><span className="text-ink-3">{def.name}</span>{String(value)}</span>;
    case 'url': {
      // Shown as a link only when it is an ordinary one; anything else is shown as plain text.
      if (!SAFE_LINK.test(String(value))) return <span className="chip-plain max-w-[160px]"><span className="truncate">{String(value)}</span></span>;
      let host = String(value);
      try { host = new URL(String(value)).hostname.replace(/^www\./, ''); } catch { /* keep the raw text */ }
      return (
        <a href={String(value)} target="_blank" rel="noreferrer noopener" onClick={(e) => e.stopPropagation()} className="chip-plain underline decoration-line-2 underline-offset-2 hover:text-ink" title={String(value)}>
          <ExternalLink className="size-3" /><span className="max-w-[120px] truncate">{host}</span>
        </a>
      );
    }
    default:
      return <span className="chip-plain max-w-[160px]" title={`${def.name}: ${value}`}><span className="truncate">{String(value)}</span></span>;
  }
}

// ---------------------------------------------------------------- one value, edited

/** The control for a property in the task panel and the template editor. `onChange(null)` clears the value. */
export function PropEditor({ def, value, onChange, dim, placeholder = 'Empty' }: { def: PropertyDef; value: PropValue | undefined; onChange: (v: PropValue) => void; dim?: boolean; placeholder?: string }) {
  const data = useData();
  const { users } = useDerived();
  const [open, setOpen] = useState(false);
  const empty = value === null || value === undefined || value === '' || (Array.isArray(value) && !value.length);
  const tone = cn('min-h-7 w-full justify-start rounded-[2px] px-2 py-1 text-left text-[13px] hover:bg-hover', dim && 'opacity-60');

  if (def.type === 'checkbox') {
    return <div className="flex h-7 items-center px-2"><Switch checked={value === true} onChange={(v) => onChange(v)} label={def.name} /></div>;
  }

  if (def.type === 'text' || def.type === 'url' || def.type === 'number') {
    return <TextValue def={def} value={empty ? '' : String(value)} onChange={onChange} dim={dim} placeholder={placeholder} />;
  }

  const trigger = (
    <button type="button" className={cn('flex flex-wrap items-center gap-1', tone)}>
      {empty ? <span className="text-ink-3">{placeholder}</span>
        : def.type === 'person' ? <PersonLabel user={users.get(value as ID)} />
        : def.type === 'date' ? <span className="tabular">{dueLabel(value as ISODate, null, data.today)}</span>
        : <OptionChips def={def} value={value ?? null} max={8} />}
    </button>
  );

  return (
    <Pop.Root open={open} onOpenChange={setOpen}>
      <Pop.Trigger asChild>{trigger}</Pop.Trigger>
      <Pop.Content>
        {def.type === 'person' && <PersonList value={(value as ID) ?? null} onPick={(id) => { onChange(id); setOpen(false); }} />}
        {def.type === 'date' && (
          <DatePanel value={(value as ISODate) ?? null} today={data.today} weekStartsOn={data.workspace.week_starts_on} onChange={(d) => onChange(d)} onClose={() => setOpen(false)} />
        )}
        {(def.type === 'select' || def.type === 'multi_select') && (
          <OptionList
            def={def}
            multi={def.type === 'multi_select'}
            value={Array.isArray(value) ? value : typeof value === 'string' ? [value] : []}
            onChange={(next) => onChange(def.type === 'multi_select' ? next : next[0] ?? null)}
            onDone={() => setOpen(false)}
          />
        )}
      </Pop.Content>
    </Pop.Root>
  );
}

function TextValue({ def, value, onChange, dim, placeholder }: { def: PropertyDef; value: string; onChange: (v: PropValue) => void; dim?: boolean; placeholder: string }) {
  const [draft, setDraft] = useState(value);
  const [focused, setFocused] = useState(false);
  useEffect(() => {
    if (!focused) setDraft(value);
  }, [value, focused]);
  const commit = () => {
    setFocused(false);
    const next = draft.trim();
    if (next === value) return;
    if (!next) onChange(null);
    else if (def.type === 'number') {
      const n = Number(next.replace(/,/g, ''));
      if (Number.isFinite(n)) onChange(n);
      else setDraft(value);
    } else onChange(next);
  };
  return (
    <div className={cn('group/tv flex items-center gap-1', dim && !focused && 'opacity-60')}>
      <input
        value={draft}
        inputMode={def.type === 'number' ? 'decimal' : def.type === 'url' ? 'url' : undefined}
        placeholder={placeholder}
        onChange={(e) => setDraft(e.target.value)}
        onFocus={() => setFocused(true)}
        onBlur={commit}
        onKeyDown={(e) => {
          if (e.key === 'Enter') (e.target as HTMLInputElement).blur();
          if (e.key === 'Escape') {
            setDraft(value);
            e.stopPropagation();
            window.setTimeout(() => (e.target as HTMLInputElement).blur(), 0);
          }
        }}
        className="h-7 min-w-0 flex-1 rounded-[2px] bg-transparent px-2 text-[13px] hover:bg-hover focus:bg-hover"
      />
      {def.type === 'url' && value && SAFE_LINK.test(value) && (
        <a href={value} target="_blank" rel="noreferrer noopener" className="icon-btn size-6" aria-label="Open link">
          <ExternalLink className="size-3.5" />
        </a>
      )}
    </div>
  );
}

export function ClearButton({ onClick, label = 'Clear' }: { onClick: () => void; label?: string }) {
  return (
    <button type="button" onClick={onClick} aria-label={label} title={label} className="icon-btn size-6 opacity-0 group-hover/row:opacity-100 focus-visible:opacity-100">
      <X className="size-3.5" />
    </button>
  );
}
