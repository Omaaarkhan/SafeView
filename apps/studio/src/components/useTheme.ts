import { useCallback, useEffect, useRef, useState } from 'react';

export type Theme = 'light' | 'dark';
const KEY = 'safeview.studio.theme';
/** Rate-limit invert toggles to >=1.2s so rapid toggling cannot exceed 3 Hz flashing. */
const INVERT_COOLDOWN_MS = 1200;

function storedTheme(): Theme | null {
  try {
    const value = window.localStorage.getItem(KEY);
    return value === 'light' || value === 'dark' ? value : null;
  } catch {
    return null;
  }
}

export function useTheme(): [Theme, () => void] {
  const [theme, setTheme] = useState<Theme>(() => storedTheme() ?? 'dark');
  const lastToggleRef = useRef(-Infinity);

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
  }, [theme]);

  const toggle = useCallback(() => {
    const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
    if (now - lastToggleRef.current < INVERT_COOLDOWN_MS) return;
    lastToggleRef.current = now;
    setTheme((current) => {
      const next: Theme = current === 'dark' ? 'light' : 'dark';
      try {
        window.localStorage.setItem(KEY, next);
      } catch {
        /* storage unavailable: theme still applies for this session */
      }
      return next;
    });
  }, []);

  return [theme, toggle];
}

export function prefersReducedMotion(): boolean {
  return typeof window !== 'undefined' && typeof window.matchMedia === 'function'
    ? window.matchMedia('(prefers-reduced-motion: reduce)').matches
    : false;
}
