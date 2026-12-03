/**
 * V4 nearby-device registry: devices heard recently through acoustic discovery.
 *
 * Entries are keyed by the temporary device id (names are not unique). Availability
 * decays with time since the device was last *heard*: an entry is never shown as
 * available indefinitely. Signal quality is the measured SNR / sync of the burst that
 * carried the device's last message — it is a property of that reception, not a
 * distance (speaker volume, microphone sensitivity, direction and the room dominate it).
 */
import type { AvailabilityValue } from './messages';

export type DeviceState = 'available' | 'connecting' | 'connected' | 'busy' | 'unresponsive' | 'gone';

export interface SignalQuality {
  /** Mean decision-directed SNR of the received OFDM burst (dB, measured). */
  snrDb: number;
  /** Preamble correlation 0–1 (measured). */
  sync: number;
  /** Link the message arrived on. */
  link: string;
}

export interface NearbyDevice {
  id: number;
  name: string;
  /** Advertised availability (from its last message). */
  advertised: AvailabilityValue;
  protocol: number;
  capFlags: number;
  firstSeen: number;
  lastSeen: number;
  /** Number of messages heard from it. */
  heard: number;
  signal: SignalQuality | null;
  /** Local connection state with this device (set by the connection manager). */
  connection: 'none' | 'connecting' | 'connected' | 'failed';
  /** Recent requests to it went unanswered. */
  unresponsive: boolean;
  /** Two different devices answered with this id in one round (connect is disabled until a rescan). */
  idConflict: boolean;
  /** Another nearby device advertises the same display name. */
  duplicateName: boolean;
}

export interface RegistryOptions {
  /** After this long without hearing a device it is shown as no longer detected. */
  staleMs?: number;
  /** After this long it is removed. */
  expireMs?: number;
  maxDevices?: number;
}

export class DeviceRegistry {
  private devices = new Map<number, NearbyDevice>();
  readonly staleMs: number;
  readonly expireMs: number;
  private readonly max: number;

  constructor(o: RegistryOptions = {}) {
    this.staleMs = o.staleMs ?? 2 * 60 * 1000;
    this.expireMs = o.expireMs ?? 10 * 60 * 1000;
    this.max = o.maxDevices ?? 32;
  }

  /** Record a message heard from a device. `round` groups responses to one discovery round (id-conflict detection). */
  observe(
    now: number,
    d: { id: number; name: string; advertised: AvailabilityValue; protocol: number; capFlags: number; signal: SignalQuality | null },
    roundKey?: string,
  ): NearbyDevice {
    let e = this.devices.get(d.id);
    if (e && roundKey && this.roundSeen.get(d.id) === roundKey && e.name !== d.name) e.idConflict = true;
    if (!e) {
      if (this.devices.size >= this.max) this.evictOldest();
      e = { id: d.id, name: d.name, advertised: d.advertised, protocol: d.protocol, capFlags: d.capFlags, firstSeen: now, lastSeen: now, heard: 0, signal: null, connection: 'none', unresponsive: false, idConflict: false, duplicateName: false };
      this.devices.set(d.id, e);
    }
    if (roundKey) this.roundSeen.set(d.id, roundKey);
    e.name = d.name;
    e.advertised = d.advertised;
    e.protocol = d.protocol;
    e.capFlags = d.capFlags;
    e.lastSeen = now;
    e.heard++;
    e.unresponsive = false;
    if (d.signal) e.signal = d.signal;
    this.markDuplicateNames();
    return e;
  }
  private roundSeen = new Map<number, string>();

  /** A new scan clears conflict flags (the devices are asked again). */
  newScan(): void {
    for (const e of this.devices.values()) e.idConflict = false;
    this.roundSeen.clear();
  }

  get(id: number): NearbyDevice | undefined {
    return this.devices.get(id);
  }

  touch(id: number, now: number): void {
    const e = this.devices.get(id);
    if (e) {
      e.lastSeen = now;
      e.unresponsive = false;
    }
  }

  setConnection(id: number, c: NearbyDevice['connection']): void {
    const e = this.devices.get(id);
    if (e) e.connection = c;
  }

  markUnresponsive(id: number): void {
    const e = this.devices.get(id);
    if (e) e.unresponsive = true;
  }

  remove(id: number): void {
    this.devices.delete(id);
    this.markDuplicateNames();
  }

  clear(): void {
    this.devices.clear();
    this.roundSeen.clear();
  }

  /** Drop expired entries. */
  prune(now: number): void {
    for (const [id, e] of this.devices) if (now - e.lastSeen > this.expireMs && e.connection !== 'connected') this.devices.delete(id);
    this.markDuplicateNames();
  }

  stateOf(e: NearbyDevice, now: number): DeviceState {
    if (e.connection === 'connected') return 'connected';
    if (e.connection === 'connecting') return 'connecting';
    if (now - e.lastSeen > this.staleMs) return 'gone';
    if (e.unresponsive) return 'unresponsive';
    if (e.advertised !== 0) return 'busy';
    return 'available';
  }

  list(now: number): Array<NearbyDevice & { state: DeviceState; ageMs: number }> {
    this.prune(now);
    return [...this.devices.values()].sort((a, b) => b.lastSeen - a.lastSeen).map((e) => ({ ...e, signal: e.signal ? { ...e.signal } : null, state: this.stateOf(e, now), ageMs: now - e.lastSeen }));
  }

  private evictOldest(): void {
    let oldest: NearbyDevice | null = null;
    for (const e of this.devices.values()) if (e.connection !== 'connected' && (!oldest || e.lastSeen < oldest.lastSeen)) oldest = e;
    if (oldest) this.devices.delete(oldest.id);
  }

  private markDuplicateNames(): void {
    const count = new Map<string, number>();
    for (const e of this.devices.values()) count.set(e.name, (count.get(e.name) ?? 0) + 1);
    for (const e of this.devices.values()) e.duplicateName = (count.get(e.name) ?? 0) > 1;
  }
}
