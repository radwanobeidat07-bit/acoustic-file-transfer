/**
 * Persistent replay guard for encrypted APP frames (V9.1).
 *
 * Every sealed APP frame carries a fresh random 96-bit AES-GCM nonce. A recording of a genuine
 * frame therefore authenticates again when it is played back later. Within one session the
 * node's duplicate handling absorbs that, but after a reload (or after the history was cleared)
 * a replayed message used to appear as a new, authentic message from the paired device.
 *
 * The guard remembers, per paired device, the first 8 bytes of the nonce of every frame that
 * AUTHENTICATED (forged frames never enter the store) and survives reloads through a small
 * key-value store:
 *
 *   status 'new'      never seen: open it, then accept()
 *   status 'session'  accepted earlier in THIS session: an ordinary retransmission; the node's
 *                     own duplicate logic decides (a repeated text fragment is re-acknowledged)
 *   status 'replay'   accepted in an EARLIER session: dropped before decryption
 *
 * Bound: the last MAX_PER_PEER nonces per device (ring). A recording older than that many
 * encrypted frames from the same device is no longer recognised: documented in
 * KNOWN_LIMITATIONS.md. 64-bit prefixes of random nonces collide with probability ~n²/2^65,
 * negligible for a few thousand frames.
 */

export interface ReplayKV {
  get(key: string): string | null;
  set(key: string, value: string): void;
  remove(key: string): void;
}

export type ReplayStatus = 'new' | 'session' | 'replay';

export const MAX_PER_PEER = 1024;
const PREFIX = 'aft9-replay:';

function tag(nonce: Uint8Array): string {
  let s = '';
  for (let i = 0; i < 8; i++) s += (nonce[i] ?? 0).toString(16).padStart(2, '0');
  return s;
}

export class AppReplayGuard {
  private persisted = new Map<number, { ring: string[]; set: Set<string> }>();
  private session = new Set<string>();
  private dirty = new Set<number>();
  stats = { replaysBlocked: 0 };

  constructor(private readonly kv: ReplayKV | null = null) {}

  private load(peer: number): { ring: string[]; set: Set<string> } {
    let p = this.persisted.get(peer);
    if (p) return p;
    let ring: string[] = [];
    try {
      const raw = this.kv?.get(PREFIX + (peer >>> 0).toString(16));
      if (raw) ring = String(raw).match(/[0-9a-f]{16}/g)?.slice(-MAX_PER_PEER) ?? [];
    } catch { /* unreadable store: start empty (fails open only for frames older than this session) */ }
    p = { ring, set: new Set(ring) };
    this.persisted.set(peer, p);
    return p;
  }

  status(peer: number, nonce: Uint8Array): ReplayStatus {
    const t = tag(nonce);
    if (this.session.has(`${peer >>> 0}:${t}`)) return 'session';
    return this.load(peer >>> 0).set.has(t) ? 'replay' : 'new';
  }

  /** Record an authenticated frame's nonce. */
  accept(peer: number, nonce: Uint8Array): void {
    const id = peer >>> 0;
    const t = tag(nonce);
    this.session.add(`${id}:${t}`);
    if (this.session.size > 8192) this.session.delete(this.session.values().next().value as string);
    const p = this.load(id);
    if (p.set.has(t)) return;
    p.ring.push(t);
    p.set.add(t);
    while (p.ring.length > MAX_PER_PEER) p.set.delete(p.ring.shift()!);
    this.dirty.add(id);
    this.flush();
  }

  /** Write changed rings (a 16 kB string per device at most). */
  flush(): void {
    if (!this.kv) return void this.dirty.clear();
    for (const id of this.dirty) {
      const p = this.persisted.get(id);
      if (!p) continue;
      try { this.kv.set(PREFIX + id.toString(16), p.ring.join('')); } catch { /* quota: keep in memory */ }
    }
    this.dirty.clear();
  }

  /** Forget a device (trust revoked). */
  forget(peer: number): void {
    const id = peer >>> 0;
    this.persisted.delete(id);
    try { this.kv?.remove(PREFIX + id.toString(16)); } catch { /* ignore */ }
  }

  /** Remove stores of devices that are no longer trusted. */
  retainOnly(peers: Iterable<number>, allStoredIds: Iterable<number>): void {
    const keep = new Set([...peers].map((p) => p >>> 0));
    for (const id of allStoredIds) if (!keep.has(id >>> 0)) this.forget(id);
  }
}

/** A localStorage-backed store (browser), or null when storage is unavailable. */
export function localReplayKV(): ReplayKV | null {
  try {
    const ls = globalThis.localStorage;
    if (!ls) return null;
    return {
      get: (k) => ls.getItem(k),
      set: (k, v) => ls.setItem(k, v),
      remove: (k) => ls.removeItem(k),
    };
  } catch {
    return null;
  }
}

/** Device ids that currently have a stored ring (browser). */
export function storedReplayPeers(): number[] {
  const out: number[] = [];
  try {
    const ls = globalThis.localStorage;
    for (let i = 0; ls && i < ls.length; i++) {
      const k = ls.key(i);
      if (k?.startsWith(PREFIX)) out.push(parseInt(k.slice(PREFIX.length), 16) >>> 0);
    }
  } catch { /* ignore */ }
  return out;
}
