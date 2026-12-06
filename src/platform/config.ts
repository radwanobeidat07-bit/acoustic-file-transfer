/**
 * V20 acoustic device configuration (V9.1, experimental).
 *
 * A paired device can PROPOSE a small set of application preferences over sound. Nothing runs
 * and nothing changes by itself:
 *   - only schema 1 ("preferences"): a JSON object with whitelisted keys and validated values;
 *     an unknown key or invalid value rejects the whole proposal (no partial application);
 *   - only from paired devices, over an authenticated (encrypted) frame; plain proposals are
 *     dropped, whatever device id they claim;
 *   - every accepted proposal waits for the user, who sees each change and taps Apply or
 *     Reject; at most MAX_PENDING wait, each for PENDING_MS;
 *   - no code, URLs, files or commands: the schema has no field that could carry them.
 * Other applications can implement the same decoder from docs/PROTOCOL_SPEC.md (APP kind CONFIG).
 */

export const CONFIG_SCHEMA_PREFS = 1;
export const MAX_PENDING = 5;
export const PENDING_MS = 10 * 60 * 1000;

export type PrefKey = 'name' | 'theme' | 'discoverable' | 'receipts' | 'readReceipts';

export interface Prefs {
  name?: string;
  theme?: 'light' | 'dark' | 'system';
  discoverable?: boolean;
  receipts?: boolean;
  readReceipts?: boolean;
}

export const PREF_LABELS: Record<PrefKey, string> = {
  name: 'Device name',
  theme: 'Appearance',
  discoverable: 'Answer announcements from nearby devices',
  receipts: 'Confirm received broadcast files when asked',
  readReceipts: 'Send read receipts',
};

const KEYS = Object.keys(PREF_LABELS) as PrefKey[];

export function validatePrefs(body: string): { ok: true; prefs: Prefs } | { ok: false; reason: string } {
  let v: unknown;
  try { v = JSON.parse(body); } catch { return { ok: false, reason: 'not valid JSON' }; }
  if (!v || typeof v !== 'object' || Array.isArray(v)) return { ok: false, reason: 'not an object' };
  const o = v as Record<string, unknown>;
  const keys = Object.keys(o);
  if (!keys.length) return { ok: false, reason: 'no settings in the proposal' };
  const out: Prefs = {};
  for (const k of keys) {
    if (!KEYS.includes(k as PrefKey)) return { ok: false, reason: `setting "${k.slice(0, 24)}" is not allowed` };
    const val = o[k];
    switch (k as PrefKey) {
      case 'name': {
        if (typeof val !== 'string') return { ok: false, reason: 'name must be text' };
        // Letters, digits, spaces and common punctuation only; no control or bidi-override characters.
        const clean = val.normalize('NFC').replace(/[\p{Cc}\p{Cf}]/gu, '').trim();
        if (!clean || clean.length > 24 || clean !== val.normalize('NFC').trim()) return { ok: false, reason: 'name must be 1–24 printable characters' };
        out.name = clean;
        break;
      }
      case 'theme':
        if (val !== 'light' && val !== 'dark' && val !== 'system') return { ok: false, reason: 'appearance must be light, dark or system' };
        out.theme = val;
        break;
      default:
        if (typeof val !== 'boolean') return { ok: false, reason: `${k} must be on or off` };
        out[k as 'discoverable' | 'receipts' | 'readReceipts'] = val;
    }
  }
  return { ok: true, prefs: out };
}

export function encodePrefs(p: Prefs): string {
  const v = validatePrefs(JSON.stringify(p));
  if (!v.ok) throw new Error(v.reason);
  return JSON.stringify(v.prefs);
}

export function describePrefs(p: Prefs): Array<{ key: PrefKey; label: string; value: string }> {
  return (Object.keys(p) as PrefKey[]).map((k) => ({
    key: k,
    label: PREF_LABELS[k],
    value: typeof p[k] === 'boolean' ? (p[k] ? 'On' : 'Off') : k === 'theme' ? String(p[k]).replace(/^./, (c) => c.toUpperCase()) : String(p[k]),
  }));
}

export interface ConfigProposal {
  id: number;
  from: number;
  fromName: string;
  at: number;
  prefs: Prefs;
}

export type ConfigVerdict = { queued: ConfigProposal } | { rejected: string };

export class ConfigInbox {
  pending: ConfigProposal[] = [];
  readonly log: Array<{ at: number; text: string }> = [];
  private seq = 0;

  constructor(private readonly now: () => number) {}

  private note(text: string): void {
    this.log.push({ at: this.now(), text });
    if (this.log.length > 50) this.log.shift();
  }

  private expire(): void {
    const t = this.now();
    this.pending = this.pending.filter((p) => t - p.at < PENDING_MS);
  }

  receive(schema: number, body: string, from: number, fromName: string, secure: boolean, paired: boolean): ConfigVerdict {
    this.expire();
    const reject = (why: string): ConfigVerdict => { this.note(`Proposal from ${fromName} rejected: ${why}`); return { rejected: why }; };
    if (!paired) return reject('only paired devices can propose settings');
    if (!secure) return reject('the proposal was not encrypted and authenticated');
    if (schema !== CONFIG_SCHEMA_PREFS) return reject(`unknown configuration schema ${schema}`);
    const v = validatePrefs(body);
    if (!v.ok) return reject(v.reason);
    if (this.pending.length >= MAX_PENDING) return reject('too many proposals are already waiting');
    // A newer proposal from the same device replaces its older one.
    this.pending = this.pending.filter((p) => p.from !== from);
    const p: ConfigProposal = { id: ++this.seq, from, fromName, at: this.now(), prefs: v.prefs };
    this.pending.push(p);
    this.note(`Proposal from ${fromName} waiting for your approval`);
    return { queued: p };
  }

  /** Remove and return a proposal the user approved (null if expired or unknown). */
  take(id: number): ConfigProposal | null {
    this.expire();
    const p = this.pending.find((x) => x.id === id) ?? null;
    this.pending = this.pending.filter((x) => x.id !== id);
    return p;
  }

  dismiss(id: number): void {
    const p = this.pending.find((x) => x.id === id);
    if (p) this.note(`Proposal from ${p.fromName} rejected by you`);
    this.pending = this.pending.filter((x) => x.id !== id);
  }
}
