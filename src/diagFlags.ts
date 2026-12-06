/**
 * V9.2 developer switches (stored on this device only).
 * v82Receiver: Home → Receive starts with exactly the V8.2 decoder configuration (no ranging buffer,
 * no APP-frame routing to Chats/Nearby). For comparing reception when automatic V9 reception fails.
 */
const KEY = 'aft92-v82-receiver';

export function v82ReceiverMode(): boolean {
  try { return localStorage.getItem(KEY) === '1'; } catch { return false; }
}

export function setV82ReceiverMode(on: boolean): void {
  try { if (on) localStorage.setItem(KEY, '1'); else localStorage.removeItem(KEY); } catch { /* storage unavailable */ }
}

/**
 * V9.3 Developer Mode (off by default, stored on this device). When on, the Engineering Lab and
 * technical details (profiles, packet counts, per-direction link data) are shown. It changes only
 * what is displayed, never how the modem works.
 */
const DEV_KEY = 'aft93-developer';
const devListeners = new Set<(on: boolean) => void>();

export function developerMode(): boolean {
  try { return localStorage.getItem(DEV_KEY) === '1'; } catch { return false; }
}

export function setDeveloperMode(on: boolean): void {
  try { if (on) localStorage.setItem(DEV_KEY, '1'); else localStorage.removeItem(DEV_KEY); } catch { /* storage unavailable */ }
  for (const l of devListeners) l(on);
}

export function onDeveloperMode(fn: (on: boolean) => void): () => void {
  devListeners.add(fn);
  return () => devListeners.delete(fn);
}
