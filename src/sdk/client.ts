/**
 * V15 SDK — live client (browsers only: Web Audio, getUserMedia, WebCrypto, IndexedDB).
 *
 * A thin, event-based facade over the same runtime the app uses (src/platform/runtime.ts),
 * so behaviour, security rules and delivery states are identical:
 *
 *   const c = new AcousticClient({ name: 'Kiosk' });
 *   await c.startListening();                 // call from a user gesture
 *   c.on('message', (m) => …);
 *   const m = await c.sendMessage(peerId, 'hi'); // m.state: delivered | unconfirmed | failed
 *
 * Only one AcousticClient (one runtime) exists per page. Nothing is transmitted unless a
 * method is called; nothing is recorded unless startListening() is called.
 */
import { platform, type PlatformRuntime } from '../platform/runtime';
import type { ChatMessage, ClockRun, Peer, RangingRun, ReceiptSummary } from '../platform/node';

export type { ChatMessage, ClockRun, Peer, RangingRun, ReceiptSummary };

export interface ClientEvents {
  message: (m: ChatMessage) => void;
  peer: (p: Peer) => void;
  file: (f: { name: string; mime: string; size: number; url: string; encrypted: boolean }) => void;
  change: () => void;
}

export class AcousticClient {
  private readonly rt: PlatformRuntime = platform;
  private readonly listeners: { [K in keyof ClientEvents]: Set<ClientEvents[K]> } = { message: new Set(), peer: new Set(), file: new Set(), change: new Set() };
  private seenMsgs = new Set<string>();
  private seenPeers = new Map<number, number>();
  private seenFiles = new Set<number>();
  private unsub: (() => void) | null = null;

  constructor(o: { name?: string } = {}) {
    void this.rt.init().then(() => {
      if (o.name) this.rt.setName(o.name);
      this.prime();
    });
    this.unsub = this.rt.subscribe(() => this.diff());
  }

  /** Short id of this device (first 4 bytes of its identity hash), once initialised. */
  get id(): number | null {
    return this.rt.node?.id ?? null;
  }

  get listening(): boolean {
    return this.rt.listening;
  }

  get peers(): Peer[] {
    return this.rt.node ? [...this.rt.node.peers.values()] : [];
  }

  on<K extends keyof ClientEvents>(event: K, fn: ClientEvents[K]): () => void {
    this.listeners[event].add(fn);
    return () => this.listeners[event].delete(fn);
  }

  async startListening(): Promise<void> {
    this.rt.ensurePlayer();
    await this.rt.startListening();
  }

  stopListening(): void {
    this.rt.stopListening();
  }

  private async node() {
    await this.rt.init();
    if (!this.rt.node) throw new Error('acoustic runtime unavailable (Web Crypto requires a secure context)');
    this.rt.ensurePlayer();
    return this.rt.node;
  }

  /** Direct (acknowledged; encrypted when paired) or broadcast message. Resolves with the final state. */
  async sendMessage(to: number | 'all' | { room: number }, text: string): Promise<ChatMessage> {
    return (await this.node()).sendText(to, text);
  }

  /** One short presence announcement; devices that answer appear through the 'peer' event. */
  async announce(): Promise<void> {
    await (await this.node()).announce();
  }

  /** Announce, then collect the devices that answered within `windowMs`. Only devices actually heard are returned. */
  async discover(windowMs = 3000): Promise<Peer[]> {
    const before = performance.now(); // peers carry the runtime clock (performance.now)
    await this.announce();
    await new Promise((r) => setTimeout(r, windowMs));
    return this.peers.filter((p) => p.lastSeen >= before - 50);
  }

  /** Send a file over the quiet direct path (one-way, with recovery packets) to every listening device. */
  async sendFile(file: { name: string; mime: string; bytes: Uint8Array }): Promise<{ tid: number; seconds: number }> {
    await this.node();
    return this.rt.sendFileOneWay(file);
  }

  /** Ask receivers of a broadcast file to report; only devices that answer are listed. */
  async requestReceipts(tid: number, sha256: Uint8Array, slots = 6): Promise<ReceiptSummary> {
    return (await this.node()).requestReceipts(tid, sha256, slots);
  }

  /** Experimental two-way acoustic ranging with a device that has answered before. */
  async measureDistance(peer: number, repeats = 3): Promise<RangingRun> {
    return (await this.node()).measureDistance(peer, repeats);
  }

  /** V29 (experimental): offset and drift between this device's and a peer's microphone sample clocks. */
  async estimateClockOffset(peer: number, repeats = 4): Promise<ClockRun> {
    return (await this.node()).estimateClockOffset(peer, repeats);
  }

  close(): void {
    this.unsub?.();
    this.unsub = null;
  }

  private prime(): void {
    const n = this.rt.node;
    if (!n) return;
    for (const c of n.conversations.values()) for (const m of c.messages) this.seenMsgs.add(m.key);
    for (const p of n.peers.values()) this.seenPeers.set(p.id, p.lastSeen);
    for (const f of this.rt.inbox) this.seenFiles.add(f.transferId);
  }

  private diff(): void {
    const n = this.rt.node;
    if (!n) return;
    for (const c of n.conversations.values()) {
      for (const m of c.messages) {
        if (m.outgoing || m.note || this.seenMsgs.has(m.key)) continue;
        this.seenMsgs.add(m.key);
        this.listeners.message.forEach((l) => l(m));
      }
    }
    for (const p of n.peers.values()) {
      if (this.seenPeers.get(p.id) === p.lastSeen) continue;
      this.seenPeers.set(p.id, p.lastSeen);
      this.listeners.peer.forEach((l) => l(p));
    }
    for (const f of this.rt.inbox) {
      if (this.seenFiles.has(f.transferId)) continue;
      this.seenFiles.add(f.transferId);
      this.listeners.file.forEach((l) => l({ name: f.name, mime: f.mime, size: f.size, url: f.url, encrypted: f.encrypted }));
    }
    this.listeners.change.forEach((l) => l());
  }
}
