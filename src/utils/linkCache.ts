import { CACHE_MAX_AGE_MS, type LinkCache } from '../protocol/adaptive/strategy';

/**
 * Link knowledge from the last receiver-confirmed V3.1 session on this device, so a
 * repeated transfer can start immediately in a configuration the channel just proved.
 * Stored locally only (it never leaves the device); ignored after 15 minutes.
 */
const KEY = 'afx.linkCache.v31';

export function loadLinkCache(now = Date.now()): LinkCache | null {
  try {
    const c = JSON.parse(localStorage.getItem(KEY) ?? 'null') as LinkCache | null;
    if (!c || typeof c.at !== 'number' || now - c.at > CACHE_MAX_AGE_MS) return null;
    return c;
  } catch {
    return null;
  }
}

export function saveLinkCache(c: LinkCache | null): void {
  try {
    if (c) localStorage.setItem(KEY, JSON.stringify(c));
    else localStorage.removeItem(KEY);
  } catch {
    /* storage unavailable: caching is an optimisation only */
  }
}
