// Small building blocks used everywhere: menus, popovers, dialogs, avatars, chips, toasts.
import { forwardRef, useEffect, useRef, useState, useSyncExternalStore, type ComponentProps, type ReactNode } from 'react';
import { Dialog, DropdownMenu, Popover, Switch as RSwitch, Tooltip } from 'radix-ui';
import { Check, ChevronRight, X } from 'lucide-react';
import type { User } from '@shared/types';
import { dismiss, useToasts } from '@/lib/toast';

export const cn = (...parts: (string | false | null | undefined)[]) => parts.filter(Boolean).join(' ');

// ---------------------------------------------------------------- brand

/** The mark: a ring with a centre. A whole, and a part of it. */
export function Logo({ size = 22, className }: { size?: number; className?: string }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" className={className} aria-hidden="true">
      <circle cx="12" cy="12" r="9.6" fill="none" stroke="var(--ink)" strokeWidth="1.7" />
      <circle cx="12" cy="12" r="3.8" fill="var(--accent)" />
    </svg>
  );
}

// ---------------------------------------------------------------- people

/** Two letters for an agent: its initials when the name has two words, else its first two letters. */
export const agentCode = (name: string) => {
  const words = name.trim().split(/\s+/).filter(Boolean);
  const raw = words.length >= 2 ? words[0][0] + words[1][0] : (words[0] ?? '?').slice(0, 2);
  return raw.toUpperCase();
};

/**
 * A member of the workspace. A person is a filled circle; an agent is an outlined square of the same area.
 * `live` adds the small amber mark that says this member has work in progress.
 */
export function Avatar({ user, size = 20, className, live }: { user: User | undefined | null; size?: number; className?: string; live?: boolean }) {
  const box = { width: size, height: size };
  if (!user) {
    return <span style={box} className={cn('inline-flex shrink-0 rounded-full border border-dashed border-line-2', className)} />;
  }
  const mark = live ? (
    <span className="absolute -top-[2px] -right-[2px] size-[7px] rounded-full bg-accent ring-2 ring-[var(--avatar-ring,var(--paper))]" />
  ) : null;
  if (user.kind === 'agent') {
    const side = Math.round(size * 0.886);
    return (
      <span style={box} title={`${user.name} (agent)`} className={cn('relative inline-flex shrink-0 items-center justify-center', className)}>
        <span
          style={{ width: side, height: side, fontSize: Math.max(7, Math.round(size * 0.36)) }}
          className="inline-flex items-center justify-center rounded-[3px] font-mono leading-none font-medium text-ink-2 shadow-[inset_0_0_0_1.2px_var(--ink-3)] select-none"
        >
          {agentCode(user.name)}
        </span>
        {mark}
      </span>
    );
  }
  const initials = user.name.split(/\s+/).filter(Boolean).slice(0, 2).map((p) => p[0]?.toUpperCase()).join('') || '?';
  return (
    <span style={box} title={user.name} className={cn('relative inline-flex shrink-0', className)}>
      {user.avatar_url ? (
        <img src={user.avatar_url} alt={user.name} referrerPolicy="no-referrer" style={box} className="rounded-full object-cover" />
      ) : (
        <span
          style={{ ...box, fontSize: Math.max(7.5, Math.round(size * 0.38)) }}
          className="inline-flex items-center justify-center rounded-full bg-[color-mix(in_oklab,var(--ink)_15%,transparent)] leading-none font-semibold text-ink select-none"
        >
          {initials}
        </span>
      )}
      {mark}
    </span>
  );
}

// ---------------------------------------------------------------- chips

export function Chip({ color = 'gray', children, className, onRemove }: { color?: string; children: ReactNode; className?: string; onRemove?: () => void }) {
  return (
    <span className={cn('chip', className)} data-color={color}>
      <span>{children}</span>
      {onRemove && (
        <button type="button" onClick={(e) => { e.stopPropagation(); onRemove(); }} className="-mr-0.5 opacity-60 hover:opacity-100" aria-label="Remove">
          <X className="size-3" />
        </button>
      )}
    </span>
  );
}

export const Dot = ({ color }: { color?: string }) => (
  <span data-color={color ?? 'gray'} className="inline-block size-2 shrink-0 rounded-full" style={{ background: 'var(--dot)' }} />
);

export const Kbd = ({ children }: { children: ReactNode }) => <kbd className="kbd">{children}</kbd>;

// ---------------------------------------------------------------- tooltip

export function Tip({ label, children, side = 'bottom', keys }: { label: ReactNode; children: ReactNode; side?: 'top' | 'bottom' | 'left' | 'right'; keys?: string }) {
  return (
    <Tooltip.Root>
      <Tooltip.Trigger asChild>{children}</Tooltip.Trigger>
      <Tooltip.Portal>
        <Tooltip.Content
          side={side}
          sideOffset={6}
          collisionPadding={8}
          className="z-[70] flex items-center gap-2 rounded-[5px] bg-ink px-2 py-1 text-[12px] font-medium text-paper shadow-lg animate-fade"
        >
          {label}
          {keys && <span className="font-mono text-[10.5px] opacity-60">{keys}</span>}
        </Tooltip.Content>
      </Tooltip.Portal>
    </Tooltip.Root>
  );
}

// ---------------------------------------------------------------- menus

const MenuContent = forwardRef<HTMLDivElement, ComponentProps<typeof DropdownMenu.Content>>(({ className, ...props }, ref) => (
  <DropdownMenu.Portal>
    <DropdownMenu.Content ref={ref} sideOffset={6} align="start" collisionPadding={8} className={cn('menu', className)} {...props} />
  </DropdownMenu.Portal>
));

const MenuItem = forwardRef<HTMLDivElement, ComponentProps<typeof DropdownMenu.Item> & { danger?: boolean; hint?: ReactNode }>(
  ({ className, danger, hint, children, ...props }, ref) => (
    <DropdownMenu.Item ref={ref} className={cn('menu-item', className)} data-danger={danger ? '' : undefined} {...props}>
      {children}
      {hint && <span className="ml-auto pl-4 text-[11.5px] text-ink-3">{hint}</span>}
    </DropdownMenu.Item>
  ),
);

const MenuCheck = ({ checked, children, onSelect, keepOpen }: { checked: boolean; children: ReactNode; onSelect: () => void; keepOpen?: boolean }) => (
  <DropdownMenu.Item
    className="menu-item"
    onSelect={(e) => {
      if (keepOpen) e.preventDefault();
      onSelect();
    }}
  >
    {children}
    <Check className={cn('ml-auto size-[14px]', checked ? 'opacity-100' : 'opacity-0')} />
  </DropdownMenu.Item>
);

const MenuSubTrigger = forwardRef<HTMLDivElement, ComponentProps<typeof DropdownMenu.SubTrigger>>(({ className, children, ...props }, ref) => (
  <DropdownMenu.SubTrigger ref={ref} className={cn('menu-item', className)} {...props}>
    {children}
    <ChevronRight className="ml-auto size-[14px] text-ink-3" />
  </DropdownMenu.SubTrigger>
));

const MenuSubContent = forwardRef<HTMLDivElement, ComponentProps<typeof DropdownMenu.SubContent>>(({ className, ...props }, ref) => (
  <DropdownMenu.Portal>
    <DropdownMenu.SubContent ref={ref} sideOffset={4} alignOffset={-4} collisionPadding={8} className={cn('menu', className)} {...props} />
  </DropdownMenu.Portal>
));

export const Menu = {
  Root: DropdownMenu.Root,
  Trigger: DropdownMenu.Trigger,
  Content: MenuContent,
  Item: MenuItem,
  Check: MenuCheck,
  Sub: DropdownMenu.Sub,
  SubTrigger: MenuSubTrigger,
  SubContent: MenuSubContent,
  Separator: () => <DropdownMenu.Separator className="menu-sep" />,
  Label: ({ children }: { children: ReactNode }) => <DropdownMenu.Label className="menu-label">{children}</DropdownMenu.Label>,
};

// ---------------------------------------------------------------- popover

// A pop-up never runs off the window: past the room Radix reports, it scrolls inside itself.
const PopContent = forwardRef<HTMLDivElement, ComponentProps<typeof Popover.Content>>(({ className, style, ...props }, ref) => (
  <Popover.Portal>
    <Popover.Content
      ref={ref} sideOffset={6} align="start" collisionPadding={8} className={cn('pop', className)}
      style={{ maxHeight: 'var(--radix-popover-content-available-height)', overflowY: 'auto', ...style }}
      {...props}
    />
  </Popover.Portal>
));

export const Pop = { Root: Popover.Root, Trigger: Popover.Trigger, Anchor: Popover.Anchor, Close: Popover.Close, Content: PopContent };

// ---------------------------------------------------------------- dialog

export function Modal({
  open, onOpenChange, title, description, children, width = 460,
}: { open: boolean; onOpenChange: (open: boolean) => void; title: ReactNode; description?: ReactNode; children: ReactNode; width?: number }) {
  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-[60] bg-black/30 backdrop-blur-[2px] animate-fade dark:bg-black/55" />
        <Dialog.Content
          style={{ width: `min(${width}px, calc(100vw - 32px))` }}
          className="fixed top-[14vh] left-1/2 z-[61] max-h-[76vh] -translate-x-1/2 overflow-y-auto rounded-[10px] bg-raised p-5 shadow-pop outline-none animate-pop"
        >
          <div className="mb-4 flex items-start justify-between gap-4">
            <div>
              <Dialog.Title className="text-[16px] leading-snug font-semibold">{title}</Dialog.Title>
              {description ? <Dialog.Description className="mt-1 text-[13px] text-ink-2">{description}</Dialog.Description> : <Dialog.Description className="sr-only">{typeof title === 'string' ? title : 'Dialog'}</Dialog.Description>}
            </div>
            <Dialog.Close className="icon-btn -mt-1 -mr-1" aria-label="Close">
              <X className="size-4" />
            </Dialog.Close>
          </div>
          {children}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

// ---------------------------------------------------------------- confirm

interface ConfirmRequest {
  title: string;
  body?: ReactNode;
  confirmLabel?: string;
  danger?: boolean;
  resolve: (ok: boolean) => void;
}
let confirmRequest: ConfirmRequest | null = null;
const confirmListeners = new Set<() => void>();
const emitConfirm = () => confirmListeners.forEach((l) => l());

/** Asks before something that cannot be undone. Resolves true when the person confirms. */
export function confirmDialog(opts: Omit<ConfirmRequest, 'resolve'>): Promise<boolean> {
  return new Promise((resolve) => {
    confirmRequest = { ...opts, resolve };
    emitConfirm();
  });
}

export function ConfirmHost() {
  const req = useSyncExternalStore(
    (l) => {
      confirmListeners.add(l);
      return () => confirmListeners.delete(l);
    },
    () => confirmRequest,
  );
  const answer = (ok: boolean) => {
    req?.resolve(ok);
    confirmRequest = null;
    emitConfirm();
  };
  return (
    <Modal open={!!req} onOpenChange={(o) => !o && answer(false)} title={req?.title ?? ''} description={req?.body} width={420}>
      <div className="mt-2 flex justify-end gap-2">
        <button className="btn" onClick={() => answer(false)}>Cancel</button>
        <button className={cn('btn', req?.danger ? 'btn-danger' : 'btn-primary')} onClick={() => answer(true)} autoFocus>
          {req?.confirmLabel ?? 'Confirm'}
        </button>
      </div>
    </Modal>
  );
}

// ---------------------------------------------------------------- switch, segmented

export function Switch({ checked, onChange, label }: { checked: boolean; onChange: (v: boolean) => void; label?: string }) {
  return (
    <RSwitch.Root
      checked={checked}
      onCheckedChange={onChange}
      aria-label={label}
      className="relative h-[18px] w-[30px] shrink-0 rounded-full bg-line-2 transition-colors data-[state=checked]:bg-ink"
    >
      <RSwitch.Thumb className="block size-[14px] translate-x-[2px] rounded-full bg-white shadow-sm transition-transform data-[state=checked]:translate-x-[14px] dark:data-[state=checked]:bg-paper" />
    </RSwitch.Root>
  );
}

export function Segmented<T extends string>({ value, onChange, options }: { value: T; onChange: (v: T) => void; options: { value: T; label: ReactNode; title?: string }[] }) {
  return (
    <div className="inline-flex h-8 items-center rounded-[8px] border border-line-2 p-[2px]">
      {options.map((o) => (
        <button
          key={o.value}
          type="button"
          title={o.title}
          onClick={() => onChange(o.value)}
          className={cn(
            'inline-flex h-full items-center gap-1.5 rounded-[6px] px-2.5 text-[12.5px] font-medium transition-colors',
            value === o.value ? 'bg-active text-ink' : 'text-ink-3 hover:text-ink',
          )}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}

// ---------------------------------------------------------------- inline text

/** Text that turns into an input when clicked. Enter or blur saves; Escape puts the old value back. */
export function InlineEdit({
  value, onCommit, className, placeholder, editing: controlled, onEditingChange, multiline, ariaLabel,
}: {
  value: string;
  onCommit: (v: string) => void;
  className?: string;
  placeholder?: string;
  editing?: boolean;
  onEditingChange?: (e: boolean) => void;
  multiline?: boolean;
  ariaLabel?: string;
}) {
  const [inner, setInner] = useState(false);
  const editing = controlled ?? inner;
  const setEditing = (e: boolean) => {
    setInner(e);
    onEditingChange?.(e);
  };
  const [draft, setDraft] = useState(value);
  const ref = useRef<HTMLTextAreaElement | HTMLInputElement | null>(null);

  useEffect(() => {
    if (!editing) setDraft(value);
  }, [value, editing]);

  useEffect(() => {
    if (editing && ref.current) {
      ref.current.focus();
      ref.current.select();
    }
  }, [editing]);

  // Grow a multi-line title with its text.
  useEffect(() => {
    const el = ref.current;
    if (editing && multiline && el) {
      el.style.height = 'auto';
      el.style.height = `${el.scrollHeight}px`;
    }
  }, [draft, editing, multiline]);

  const commit = () => {
    const next = draft.replace(/\s+/g, ' ').trim();
    setEditing(false);
    if (next && next !== value) onCommit(next);
    else setDraft(value);
  };

  if (!editing) {
    return (
      <span
        role="textbox"
        tabIndex={0}
        aria-label={ariaLabel}
        onClick={() => setEditing(true)}
        onKeyDown={(e) => {
          if (e.key === 'Enter') {
            e.preventDefault();
            setEditing(true);
          }
        }}
        className={cn('cursor-text', !value && 'text-ink-3', className)}
      >
        {value || placeholder}
      </span>
    );
  }
  const common = {
    value: draft,
    placeholder,
    'aria-label': ariaLabel,
    onChange: (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => setDraft(e.target.value),
    onBlur: commit,
    onKeyDown: (e: React.KeyboardEvent) => {
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        commit();
      } else if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        setDraft(value);
        setEditing(false);
      }
    },
    className: cn('w-full resize-none bg-transparent outline-none', className),
  };
  return multiline ? <textarea ref={ref as any} rows={1} {...common} /> : <input ref={ref as any} {...common} />;
}

// ---------------------------------------------------------------- toasts

export function Toaster() {
  const items = useToasts();
  return (
    <div className="pointer-events-none fixed bottom-5 left-1/2 z-[80] flex -translate-x-1/2 flex-col items-center gap-2">
      {items.map((t) => (
        <div
          key={t.id}
          role="status"
          className={cn(
            'pointer-events-auto flex max-w-[92vw] items-center gap-3 rounded-[10px] px-3.5 py-2.5 text-[13px] font-medium shadow-pop animate-pop',
            t.kind === 'error' ? 'bg-danger text-white' : 'bg-ink text-paper',
          )}
        >
          <span>{t.message}</span>
          {t.action && (
            <button
              className="rounded-[2px] px-1.5 py-0.5 font-semibold underline decoration-current/40 underline-offset-2 hover:decoration-current"
              onClick={() => {
                t.action!.onClick();
                dismiss(t.id);
              }}
            >
              {t.action.label}
            </button>
          )}
        </div>
      ))}
    </div>
  );
}

export function EmptyState({ title, body, action }: { title: string; body?: ReactNode; action?: ReactNode }) {
  return (
    <div className="mx-auto flex max-w-[380px] flex-col items-center px-6 py-20 text-center">
      <div className="display text-[17px] leading-snug text-ink">{title}</div>
      {body && <p className="mt-2 text-[13.5px] leading-relaxed text-ink-2">{body}</p>}
      {action && <div className="mt-5">{action}</div>}
    </div>
  );
}
