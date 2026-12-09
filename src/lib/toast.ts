import { useSyncExternalStore } from 'react';

export interface ToastItem {
  id: number;
  message: string;
  kind: 'info' | 'error';
  action?: { label: string; onClick: () => void };
}

let items: ToastItem[] = [];
let seq = 0;
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((l) => l());

function push(message: string, opts: Partial<Omit<ToastItem, 'id' | 'message'>> & { duration?: number } = {}) {
  const item: ToastItem = { id: ++seq, message, kind: opts.kind ?? 'info', action: opts.action };
  items = [...items.slice(-3), item];
  emit();
  window.setTimeout(() => dismiss(item.id), opts.duration ?? (opts.action ? 7000 : opts.kind === 'error' ? 6000 : 3200));
  return item.id;
}

export function dismiss(id: number) {
  const next = items.filter((t) => t.id !== id);
  if (next.length !== items.length) {
    items = next;
    emit();
  }
}

export const toast = Object.assign(push, {
  error: (message: string) => push(message, { kind: 'error' }),
});

export function useToasts(): ToastItem[] {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => items,
  );
}
