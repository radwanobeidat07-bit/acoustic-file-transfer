/**
 * V8 acoustic pairing: SPAKE2 (RFC 9382) with a 6-digit code typed by the user, followed by
 * an exchange of the devices' identity keys encrypted under the SPAKE2 key.
 *
 *   one device SHOWS a random code and listens ("shower", SPAKE2 party B);
 *   the other device's user TYPES that code ("joiner", SPAKE2 party A).
 *
 *   P1 joiner→shower  [A8 01] pA (33, compressed)
 *   P2 shower→joiner  [A8 02] pB (33) ‖ cB (32) ‖ AEAD_s2j(shower identity key (33) ‖ nameLen ‖ name)
 *   P3 joiner→shower  [A8 03] cA (32) ‖ AEAD_j2s(joiner identity key (33) ‖ nameLen ‖ name)
 *   P4 shower→joiner  [A8 04] ack = HMAC-SHA-256(K_ack, "AFT8 pair done")
 *
 * cA / cB are RFC 9382's key-confirmation MACs over the whole transcript: a device that used a
 * different code (or a man in the middle who does not know it) fails here, and the pairing
 * aborts — one guess per code; a new code is needed for the next attempt. The identity keys
 * travel encrypted and are bound to the transcript (AAD = Hash(TT)), so a successful pairing
 * authenticates exactly the two identity keys that took part. The code itself never travels.
 *
 * Sub-keys (HKDF-SHA256, salt = Hash(TT), IKM = Ke): "AFT8 pair s2j" / "AFT8 pair j2s" (16-byte
 * AES-128-GCM keys, each used for exactly one plaintext, nonce 0), "AFT8 pair ack" (32),
 * "AFT8 pair control" (32 — the stored per-pair key for authenticated repair messages).
 *
 * The result is NOT trusted automatically: the UI shows the peer's name and fingerprint and
 * stores it only after the user presses Trust.
 */
import { hkdf } from '@noble/hashes/hkdf.js';
import { hmac } from '@noble/hashes/hmac.js';
import { sha256 as nsha256 } from '@noble/hashes/sha2.js';
import { q6ControlAirtimeMs } from '../modem/quiet6/control';
import { buf, concatBytes, constantTimeEqual, randomBytesSecure } from './bytes';
import { compressPublicKey, deviceIdOf, fingerprintOf, normalizePublicKey, type DeviceIdentity } from './identity';
import { compressElement, decompressElement, passwordScalar, spake2Finish, spake2Start, spake2Verify, type Spake2Keys, type Spake2State } from './spake2';

export const PAIR_MAGIC = 0xa8;
export const PairMsg = { P1: 1, P2: 2, P3: 3, P4: 4 } as const;
export const CODE_DIGITS = 6;
export const MAX_NAME = 24;
const ID_JOINER = new TextEncoder().encode('AFT8 joiner');
const ID_SHOWER = new TextEncoder().encode('AFT8 shower');
const ZERO_NONCE = new Uint8Array(12);

export type PairingRole = 'shower' | 'joiner';
export type PairingState = 'waiting' | 'exchanging' | 'verified' | 'failed' | 'cancelled';
export type PairingFailure = 'wrong-code' | 'no-answer' | 'invalid-message' | 'cancelled';

export interface PairingPeer {
  id: string;
  name: string;
  publicKey: Uint8Array;
  fingerprint: string;
}

export interface PairingResult {
  peer: PairingPeer;
  controlKey: Uint8Array;
  /** The other device acknowledged (joiner only; the shower always verified the joiner). */
  acknowledged: boolean;
}

export interface PairingIO {
  /** Play one control message (resolves when playback has ended). */
  send(sessionId: number, seq: number, payload: Uint8Array): Promise<void>;
  setTimer(ms: number, cb: () => void): number;
  clearTimer(id: number): void;
  now(): number;
}

export interface PairingEvent {
  t: number;
  what: string;
}

/** A uniformly random 6-digit code (rejection sampling, no modulo bias). */
export function newPairingCode(rand: (n: number) => Uint8Array = randomBytesSecure): string {
  for (;;) {
    const v = new DataView(rand(4).buffer).getUint32(0);
    if (v < 4294000000) return String(v % 1000000).padStart(CODE_DIGITS, '0');
  }
}

export function validCode(code: string): boolean {
  return new RegExp(`^\\d{${CODE_DIGITS}}$`).test(code.trim());
}

function subkey(keys: Spake2Keys, label: string, len: number): Uint8Array {
  return hkdf(nsha256, keys.Ke, keys.hashTT, new TextEncoder().encode(label), len);
}

async function aesKey(raw: Uint8Array): Promise<CryptoKey> {
  return crypto.subtle.importKey('raw', buf(raw), 'AES-GCM', false, ['encrypt', 'decrypt']);
}

async function box(keys: Spake2Keys, label: string, pt: Uint8Array): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: ZERO_NONCE, additionalData: buf(keys.hashTT) }, await aesKey(subkey(keys, label, 16)), buf(pt)));
}

async function unbox(keys: Spake2Keys, label: string, ct: Uint8Array): Promise<Uint8Array | null> {
  try {
    return new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: ZERO_NONCE, additionalData: buf(keys.hashTT) }, await aesKey(subkey(keys, label, 16)), buf(ct)));
  } catch {
    return null;
  }
}

function identityBlob(me: DeviceIdentity, name: string): Uint8Array {
  const n = new TextEncoder().encode(name.slice(0, MAX_NAME)).slice(0, MAX_NAME);
  return concatBytes(compressPublicKey(me.publicKey), new Uint8Array([n.length]), n);
}

async function parseIdentity(b: Uint8Array): Promise<PairingPeer | null> {
  if (b.length < 34 || b.length !== 34 + b[33] || b[33] > MAX_NAME) return null;
  let publicKey: Uint8Array;
  try {
    publicKey = normalizePublicKey(b.slice(0, 33));
  } catch {
    return null;
  }
  const name = new TextDecoder().decode(b.slice(34)).replace(/[\u0000-\u001f\u007f]/g, '').trim() || 'unnamed device';
  return { id: await deviceIdOf(publicKey), name, publicKey, fingerprint: await fingerprintOf(publicKey) };
}

export interface PairingOptions {
  role: PairingRole;
  code: string;
  me: DeviceIdentity;
  myName: string;
  io: PairingIO;
  onUpdate?(): void;
  /** Attempts of P1 / P3 before giving up (joiner). */
  attempts?: number;
  /** Extra wait (ms) per round trip beyond the computed air time. */
  marginMs?: number;
}

export class PairingSession {
  state: PairingState = 'waiting';
  failure: PairingFailure | null = null;
  result: PairingResult | null = null;
  readonly events: PairingEvent[] = [];
  readonly sessionId: number;
  private spake: Spake2State;
  private keys: Spake2Keys | null = null;
  private p1: Uint8Array | null = null;
  private p2: Uint8Array | null = null;
  private p3: Uint8Array | null = null;
  private p4: Uint8Array | null = null;
  private peerP1: Uint8Array | null = null;
  private lockedSession: number | null = null;
  private timer: number | null = null;
  private tries = 0;
  private seq = 0;
  private busy = false;
  private readonly t0: number;

  constructor(private readonly o: PairingOptions) {
    if (!validCode(o.code)) throw new Error('The pairing code must have 6 digits.');
    this.t0 = o.io.now();
    this.sessionId = new DataView(randomBytesSecure(4).buffer).getUint32(0);
    this.spake = spake2Start(o.role === 'joiner' ? 'A' : 'B', passwordScalar(o.code), ID_JOINER, ID_SHOWER);
  }

  /** Air time (ms) of the whole exchange (diagnostics / expectations). */
  static airtimeMs(nameBytes = MAX_NAME): number {
    return q6ControlAirtimeMs(35) + q6ControlAirtimeMs(2 + 33 + 32 + 34 + nameBytes + 16) + q6ControlAirtimeMs(2 + 32 + 34 + nameBytes + 16) + q6ControlAirtimeMs(34);
  }

  get elapsedMs(): number {
    return this.o.io.now() - this.t0;
  }

  start(): void {
    this.ev(this.o.role === 'joiner' ? 'pairing started (code entered)' : 'showing code, listening');
    if (this.o.role === 'joiner') {
      this.p1 = concatBytes(new Uint8Array([PAIR_MAGIC, PairMsg.P1]), compressElement(this.spake.message));
      this.state = 'exchanging';
      void this.transmit(this.p1, 'P1', () => this.waitFor('P2', this.p1!, q6ControlAirtimeMs(2 + 33 + 32 + 34 + MAX_NAME + 16)));
    }
    this.o.onUpdate?.();
  }

  cancel(): void {
    if (this.state === 'verified' || this.state === 'failed') return;
    this.clear();
    this.state = 'cancelled';
    this.failure = 'cancelled';
    this.ev('cancelled');
    this.o.onUpdate?.();
  }

  /** A quiet CONTROL message arrived (own playback included — filtered by type). */
  async handle(sessionId: number, payload: Uint8Array): Promise<void> {
    if (payload.length < 2 || payload[0] !== PAIR_MAGIC) return;
    if (this.state === 'failed' || this.state === 'cancelled') return;
    const type = payload[1];
    const mine = this.o.role === 'joiner' ? [PairMsg.P2, PairMsg.P4] : [PairMsg.P1, PairMsg.P3];
    if (!(mine as number[]).includes(type)) return; // our own echo or not for this role
    if (this.o.role === 'joiner' && sessionId !== this.sessionId) return;
    if (this.o.role === 'shower') {
      if (this.lockedSession === null && type === PairMsg.P1) this.lockedSession = sessionId;
      if (sessionId !== this.lockedSession) return;
    }
    try {
      if (type === PairMsg.P1) await this.onP1(payload);
      else if (type === PairMsg.P2) await this.onP2(payload);
      else if (type === PairMsg.P3) await this.onP3(payload);
      else if (type === PairMsg.P4) this.onP4(payload);
    } catch {
      this.fail('invalid-message');
    }
  }

  private async onP1(p: Uint8Array): Promise<void> {
    if (p.length !== 35) return;
    const pA = p.slice(2);
    if (this.peerP1) {
      // Repeated P1: answer again with the same P2 (identical bytes, no new encryption).
      if (constantTimeEqual(this.peerP1, pA) && this.p2 && !this.result) await this.transmit(this.p2, 'P2 (again)');
      return;
    }
    this.peerP1 = pA;
    this.state = 'exchanging';
    this.ev('P1 received');
    const keys = spake2Finish(this.spake, decompressElement(pA));
    this.keys = keys;
    const sealed = await box(keys, 'AFT8 pair s2j', identityBlob(this.o.me, this.o.myName));
    this.p2 = concatBytes(new Uint8Array([PAIR_MAGIC, PairMsg.P2]), compressElement(this.spake.message), keys.myConfirm, sealed);
    await this.transmit(this.p2, 'P2');
  }

  private async onP2(p: Uint8Array): Promise<void> {
    if (this.keys) {
      // Our P3 was probably lost: repeat it.
      if (this.p3 && !this.p4) await this.transmit(this.p3, 'P3 (again)');
      return;
    }
    if (p.length < 2 + 33 + 32 + 34 + 16) return this.fail('invalid-message');
    this.clear();
    const keys = spake2Finish(this.spake, decompressElement(p.slice(2, 35)));
    if (!spake2Verify(keys, p.slice(35, 67))) return this.fail('wrong-code');
    const blob = await unbox(keys, 'AFT8 pair s2j', p.slice(67));
    const peer = blob && (await parseIdentity(blob));
    if (!peer) return this.fail('invalid-message');
    this.keys = keys;
    this.ev(`P2 verified (peer ${peer.name})`);
    this.result = { peer, controlKey: subkey(keys, 'AFT8 pair control', 32), acknowledged: false };
    const sealed = await box(keys, 'AFT8 pair j2s', identityBlob(this.o.me, this.o.myName));
    this.p3 = concatBytes(new Uint8Array([PAIR_MAGIC, PairMsg.P3]), keys.myConfirm, sealed);
    this.tries = 0;
    await this.transmit(this.p3, 'P3', () => this.waitFor('P4', this.p3!, q6ControlAirtimeMs(34)));
  }

  private async onP3(p: Uint8Array): Promise<void> {
    if (!this.keys) return;
    if (this.result) {
      if (this.p4) await this.transmit(this.p4, 'P4 (again)');
      return;
    }
    if (p.length < 2 + 32 + 34 + 16) return this.fail('invalid-message');
    if (!spake2Verify(this.keys, p.slice(2, 34))) return this.fail('wrong-code');
    const blob = await unbox(this.keys, 'AFT8 pair j2s', p.slice(34));
    const peer = blob && (await parseIdentity(blob));
    if (!peer) return this.fail('invalid-message');
    this.result = { peer, controlKey: subkey(this.keys, 'AFT8 pair control', 32), acknowledged: true };
    this.p4 = concatBytes(new Uint8Array([PAIR_MAGIC, PairMsg.P4]), hmac(nsha256, subkey(this.keys, 'AFT8 pair ack', 32), new TextEncoder().encode('AFT8 pair done')));
    this.state = 'verified';
    this.ev(`P3 verified (peer ${peer.name})`);
    this.o.onUpdate?.();
    await this.transmit(this.p4, 'P4');
  }

  private onP4(p: Uint8Array): void {
    if (!this.keys || !this.result || this.state === 'verified') return;
    const want = hmac(nsha256, subkey(this.keys, 'AFT8 pair ack', 32), new TextEncoder().encode('AFT8 pair done'));
    if (p.length !== 34 || !constantTimeEqual(p.slice(2), want)) return; // not proof of anything: ignore
    this.clear();
    this.p4 = p;
    this.result.acknowledged = true;
    this.state = 'verified';
    this.ev('P4 received — the other device confirmed');
    this.o.onUpdate?.();
  }

  /** Joiner: resend `msg` until the answer arrives, at most `attempts` times. */
  private waitFor(what: string, msg: Uint8Array, answerAirMs: number): void {
    const wait = 450 + answerAirMs + (this.o.marginMs ?? 900);
    this.clear();
    this.timer = this.o.io.setTimer(wait, () => {
      this.timer = null;
      if (this.state !== 'exchanging') return;
      if (++this.tries >= (this.o.attempts ?? 4)) {
        if (what === 'P4' && this.result) {
          // The shower's key confirmation (cB) already verified: the pairing is valid even if
          // its acknowledgement was not heard.
          this.state = 'verified';
          this.ev('no P4 heard — pairing verified on this side; the other device may not have finished');
          this.o.onUpdate?.();
          return;
        }
        return this.fail('no-answer');
      }
      this.ev(`no ${what} — sending again (${this.tries + 1})`);
      void this.transmit(msg, `${msg === this.p1 ? 'P1' : 'P3'} (again)`, () => this.waitFor(what, msg, answerAirMs));
    });
  }

  private async transmit(payload: Uint8Array, label: string, then?: () => void): Promise<void> {
    if (this.busy) {
      // Already playing: the queued copy would overlap; the peer will repeat if needed.
      return;
    }
    this.busy = true;
    this.ev(`sending ${label} (${payload.length} B)`);
    try {
      await this.o.io.send(this.o.role === 'joiner' ? this.sessionId : (this.lockedSession ?? this.sessionId), this.seq++, payload);
    } finally {
      this.busy = false;
    }
    if (this.state === 'failed' || this.state === 'cancelled') return;
    then?.();
    this.o.onUpdate?.();
  }

  private fail(f: PairingFailure): void {
    this.clear();
    this.state = 'failed';
    this.failure = f;
    this.result = null;
    this.ev(`failed: ${f}`);
    this.o.onUpdate?.();
  }

  private clear(): void {
    if (this.timer !== null) this.o.io.clearTimer(this.timer);
    this.timer = null;
  }

  private ev(what: string): void {
    this.events.push({ t: Math.round(this.o.io.now() - this.t0), what });
    if (this.events.length > 60) this.events.shift();
  }
}

export const PAIRING_MESSAGES: Record<PairingFailure, string> = {
  'wrong-code': 'Pairing failed: the codes did not match (or another device interfered). Nothing was stored. Start again with a new code.',
  'no-answer': 'Pairing failed: no answer was heard from the other device. Check that it is showing its code and listening, then try again.',
  'invalid-message': 'Pairing failed: an invalid pairing message was received. Nothing was stored. Start again with a new code.',
  cancelled: 'Pairing cancelled.',
};
