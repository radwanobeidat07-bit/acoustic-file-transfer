/**
 * V8 device identity and trusted devices.
 *
 * Identity: one ECDH P-256 key pair per browser profile, generated with Web Crypto. The
 * private key is NON-EXTRACTABLE (the page can use it, but cannot read or export it) and is
 * stored as a CryptoKey object in IndexedDB. The device id is the first 8 bytes of
 * SHA-256(public key); the fingerprint shown to people is the first 10 bytes in groups.
 *
 * Trusted devices are stored only after a successful pairing AND an explicit "Trust" press.
 * A trusted device is identified by its public key, never by its display name: a device that
 * presents a different key is a different (unknown) device.
 *
 * Limits (browser storage): anyone with access to this browser profile can use the identity
 * and read the trusted list and per-pair control keys; clearing site data deletes them;
 * Safari may evict storage of sites not used for a long time (and of Home Screen apps
 * separately from Safari). See docs/SECURITY.md.
 */
import { p256 } from '@noble/curves/nist.js';
import { buf, hex } from './bytes';

export interface DeviceIdentity {
  keyPair: CryptoKeyPair;
  /** Uncompressed SEC1 public key (65 bytes). */
  publicKey: Uint8Array;
  id: string;
  fingerprint: string;
  createdAt: number;
}

export interface TrustedDevice {
  id: string;
  name: string;
  publicKey: Uint8Array;
  /** Per-pair key for authenticating repair requests and confirmations (from the pairing). */
  controlKey: Uint8Array;
  fingerprint: string;
  pairedAt: number;
}

export interface KeyValueStore {
  get<T>(key: string): Promise<T | undefined>;
  put(key: string, value: unknown): Promise<void>;
  delete(key: string): Promise<void>;
}

export class MemoryStore implements KeyValueStore {
  private m = new Map<string, unknown>();
  async get<T>(key: string): Promise<T | undefined> {
    return this.m.get(key) as T | undefined;
  }
  async put(key: string, value: unknown): Promise<void> {
    this.m.set(key, value);
  }
  async delete(key: string): Promise<void> {
    this.m.delete(key);
  }
}

/** IndexedDB store ("aft8-security" / "kv"); CryptoKey objects are stored as they are. */
export class IndexedDbStore implements KeyValueStore {
  private db: Promise<IDBDatabase> | null = null;
  private open(): Promise<IDBDatabase> {
    this.db ??= new Promise((resolve, reject) => {
      const r = indexedDB.open('aft8-security', 1);
      r.onupgradeneeded = () => r.result.createObjectStore('kv');
      r.onsuccess = () => resolve(r.result);
      r.onerror = () => reject(r.error ?? new Error('IndexedDB unavailable'));
    });
    return this.db;
  }
  private async tx<T>(mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest): Promise<T> {
    const db = await this.open();
    return new Promise<T>((resolve, reject) => {
      const t = db.transaction('kv', mode);
      const req = fn(t.objectStore('kv'));
      req.onsuccess = () => resolve(req.result as T);
      req.onerror = () => reject(req.error ?? new Error('IndexedDB request failed'));
    });
  }
  get<T>(key: string): Promise<T | undefined> {
    return this.tx<T | undefined>('readonly', (s) => s.get(key));
  }
  async put(key: string, value: unknown): Promise<void> {
    await this.tx('readwrite', (s) => s.put(value, key));
  }
  async delete(key: string): Promise<void> {
    await this.tx('readwrite', (s) => s.delete(key));
  }
}

export async function sha256(b: Uint8Array): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', buf(b)));
}

export async function deviceIdOf(publicKey: Uint8Array): Promise<string> {
  return hex((await sha256(publicKey)).slice(0, 8));
}

export async function fingerprintOf(publicKey: Uint8Array): Promise<string> {
  const h = hex((await sha256(publicKey)).slice(0, 10)).toUpperCase();
  return h.match(/.{4}/g)!.join(' ');
}

/** Accept a compressed (33) or uncompressed (65) P-256 public key; returns 65 bytes or throws. */
export function normalizePublicKey(key: Uint8Array): Uint8Array {
  const pt = p256.Point.fromBytes(key);
  pt.assertValidity();
  return pt.toBytes(false);
}

export function compressPublicKey(key: Uint8Array): Uint8Array {
  return p256.Point.fromBytes(key).toBytes(true);
}

export async function importPublicKey(key: Uint8Array): Promise<CryptoKey> {
  return crypto.subtle.importKey('raw', buf(normalizePublicKey(key)), { name: 'ECDH', namedCurve: 'P-256' }, true, []);
}

const IDENTITY_KEY = 'identity-v1';
const TRUSTED_KEY = 'trusted-v1';

export class SecurityStore {
  constructor(private readonly kv: KeyValueStore) {}

  /** This device's identity, created on first use. */
  async identity(): Promise<DeviceIdentity> {
    const have = await this.kv.get<DeviceIdentity>(IDENTITY_KEY);
    if (have?.keyPair?.privateKey) return have;
    return this.resetIdentity();
  }

  async peekIdentity(): Promise<DeviceIdentity | null> {
    return (await this.kv.get<DeviceIdentity>(IDENTITY_KEY)) ?? null;
  }

  /** New identity: every pairing made with the old one stops working (devices must pair again). */
  async resetIdentity(): Promise<DeviceIdentity> {
    const keyPair = (await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits'])) as CryptoKeyPair;
    const publicKey = new Uint8Array(await crypto.subtle.exportKey('raw', keyPair.publicKey));
    const id: DeviceIdentity = { keyPair, publicKey, id: await deviceIdOf(publicKey), fingerprint: await fingerprintOf(publicKey), createdAt: Date.now() };
    await this.kv.put(IDENTITY_KEY, id);
    await this.kv.put(TRUSTED_KEY, []);
    return id;
  }

  async trusted(): Promise<TrustedDevice[]> {
    return (await this.kv.get<TrustedDevice[]>(TRUSTED_KEY)) ?? [];
  }

  async findTrusted(id: string): Promise<TrustedDevice | null> {
    return (await this.trusted()).find((d) => d.id === id) ?? null;
  }

  /** Store a device after the user pressed Trust. Replaces an entry with the same key id. */
  async trust(d: TrustedDevice): Promise<void> {
    const list = (await this.trusted()).filter((x) => x.id !== d.id);
    list.push(d);
    await this.kv.put(TRUSTED_KEY, list);
  }

  async revoke(id: string): Promise<void> {
    await this.kv.put(TRUSTED_KEY, (await this.trusted()).filter((x) => x.id !== id));
  }
}

let sharedKv: KeyValueStore | null = null;
let shared: SecurityStore | null = null;
/** The page's key-value store (IndexedDB; memory if IndexedDB is unavailable, e.g. some private modes). */
export function securityKv(): KeyValueStore {
  sharedKv ??= typeof indexedDB !== 'undefined' ? new IndexedDbStore() : new MemoryStore();
  return sharedKv;
}
export function securityStore(): SecurityStore {
  shared ??= new SecurityStore(securityKv());
  return shared;
}
