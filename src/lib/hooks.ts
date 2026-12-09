import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ID } from '@shared/types';
import { isClosed } from '@shared/types';
import { evaluateView, resolveViewFilter } from '@shared/filter';
import { useData, useDerived } from './store';

export function useLocalStorage<T>(key: string, initial: T): [T, (v: T | ((prev: T) => T)) => void] {
  const [value, setValue] = useState<T>(() => {
    try {
      const raw = localStorage.getItem(key);
      return raw === null ? initial : (JSON.parse(raw) as T);
    } catch {
      return initial;
    }
  });
  const set = useCallback(
    (v: T | ((prev: T) => T)) => {
      setValue((prev) => {
        const next = typeof v === 'function' ? (v as (p: T) => T)(prev) : v;
        try {
          localStorage.setItem(key, JSON.stringify(next));
        } catch {
          // Storage can be full or blocked; the setting then lasts for this visit only.
        }
        return next;
      });
    },
    [key],
  );
  return [value, set];
}

const isTyping = (el: EventTarget | null) => {
  const node = el as HTMLElement | null;
  if (!node) return false;
  const tag = node.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || node.isContentEditable;
};

/**
 * Keyboard shortcuts. Keys look like 'mod+k', 'n', 'escape'. Plain-letter shortcuts are ignored while typing.
 */
export function useHotkeys(map: Record<string, (e: KeyboardEvent) => void>, deps: unknown[] = []) {
  const ref = useRef(map);
  ref.current = map;
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const mod = e.metaKey || e.ctrlKey;
      const key = e.key.toLowerCase();
      const combo = `${mod ? 'mod+' : ''}${e.shiftKey && key.length > 1 ? 'shift+' : ''}${key}`;
      const handler = ref.current[combo];
      if (!handler) return;
      if (!mod && key !== 'escape' && isTyping(e.target)) return;
      handler(e);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps);
}

/** How many open tasks each view selects. */
export function useViewCounts(): Map<ID, number> {
  const data = useData();
  const d = useDerived();
  return useMemo(() => {
    const counts = new Map<ID, number>();
    for (const v of data.views) {
      const filter = resolveViewFilter(v, data.views);
      const { matched } = evaluateView(d.tasks, { show_closed: false, hierarchy: 'flat' }, filter, d.fctx);
      let n = 0;
      for (const id of matched) if (!isClosed(d.byId.get(id)!.status)) n++;
      counts.set(v.id, n);
    }
    return counts;
  }, [data.views, d]);
}

export function useIsNarrow(breakpoint = 860): boolean {
  const [narrow, setNarrow] = useState(() => window.innerWidth < breakpoint);
  useEffect(() => {
    const on = () => setNarrow(window.innerWidth < breakpoint);
    window.addEventListener('resize', on);
    return () => window.removeEventListener('resize', on);
  }, [breakpoint]);
  return narrow;
}

/** Runs a function a short while after the last call. Used to save text as it is typed. */
export function useDebounced<A extends unknown[]>(fn: (...args: A) => void, ms: number) {
  const fnRef = useRef(fn);
  fnRef.current = fn;
  const timer = useRef<number | null>(null);
  const lastArgs = useRef<A | null>(null);
  const flush = useCallback(() => {
    if (timer.current !== null) {
      window.clearTimeout(timer.current);
      timer.current = null;
      if (lastArgs.current) fnRef.current(...lastArgs.current);
      lastArgs.current = null;
    }
  }, []);
  const call = useCallback(
    (...args: A) => {
      lastArgs.current = args;
      if (timer.current !== null) window.clearTimeout(timer.current);
      timer.current = window.setTimeout(() => {
        timer.current = null;
        const a = lastArgs.current;
        lastArgs.current = null;
        if (a) fnRef.current(...a);
      }, ms);
    },
    [ms],
  );
  useEffect(() => flush, [flush]);
  return { call, flush };
}
