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
