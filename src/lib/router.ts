// A very small router on the History API. Paths: /all, /v/:viewId, /trash, /settings/:section, /welcome.
// The open task rides along as ?t=<taskId>, so it overlays whichever view is showing.
import { useSyncExternalStore } from 'react';

const listeners = new Set<() => void>();
const emit = () => listeners.forEach((l) => l());

if (typeof window !== 'undefined') window.addEventListener('popstate', emit);

export function navigate(to: string, opts: { replace?: boolean } = {}) {
  if (to === window.location.pathname + window.location.search) return;
  window.history[opts.replace ? 'replaceState' : 'pushState'](null, '', to);
  emit();
}

const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => listeners.delete(l);
};
const snapshot = () => window.location.pathname + window.location.search;

export interface Route {
  path: string;
  /** Path split on '/', without empty parts. */
  parts: string[];
  query: URLSearchParams;
  /** The task open in the side panel, if any. */
  taskId: string | null;
}

export function useRoute(): Route {
  const href = useSyncExternalStore(subscribe, snapshot);
  const [path, search = ''] = href.split('?');
  const query = new URLSearchParams(search);
  return { path, parts: path.split('/').filter(Boolean), query, taskId: query.get('t') };
}

/** Sets or clears one query parameter, keeping the path. */
export function setQuery(key: string, value: string | null, opts: { replace?: boolean } = {}) {
  const query = new URLSearchParams(window.location.search);
  if (value === null) query.delete(key);
  else query.set(key, value);
  const qs = query.toString();
  navigate(window.location.pathname + (qs ? `?${qs}` : ''), opts);
}

export const openTask = (id: string) => setQuery('t', id);
export const closeTask = () => setQuery('t', null);
export const viewPath = (id: string) => `/v/${id}`;
