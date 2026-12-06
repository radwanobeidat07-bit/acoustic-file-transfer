/** Appearance (V11): stored locally, applied as data-theme on the document element. */
export type Theme = 'system' | 'light' | 'dark';
const THEME_KEY = 'aft9-theme';

export function loadTheme(): Theme {
  try {
    const v = localStorage.getItem(THEME_KEY);
    return v === 'light' || v === 'dark' ? v : 'system';
  } catch {
    return 'system';
  }
}

export function applyTheme(t: Theme): void {
  if (typeof document !== 'undefined') document.documentElement.dataset.theme = t;
}

export function saveTheme(t: Theme): void {
  applyTheme(t);
  try { localStorage.setItem(THEME_KEY, t); } catch { /* private mode */ }
}
