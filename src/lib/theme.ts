import { useSyncExternalStore } from 'react';

export type Theme = 'light' | 'dark' | 'system';
const KEY = 'facet.theme';
const listeners = new Set<() => void>();
const media = window.matchMedia('(prefers-color-scheme: dark)');

export const getTheme = (): Theme => {
  const t = localStorage.getItem(KEY);
  return t === 'light' || t === 'dark' ? t : 'system';
};

function apply() {
  const t = getTheme();
  const dark = t === 'dark' || (t === 'system' && media.matches);
  document.documentElement.classList.toggle('dark', dark);
}

export function setTheme(t: Theme) {
  localStorage.setItem(KEY, t);
  apply();
  listeners.forEach((l) => l());
}

media.addEventListener('change', () => {
  apply();
  listeners.forEach((l) => l());
});

export function useTheme(): { theme: Theme; dark: boolean } {
  const theme = useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    getTheme,
  );
  return { theme, dark: theme === 'dark' || (theme === 'system' && media.matches) };
}
