/**
 * V4 integration tests over the multi-device acoustic simulator (tests/meshSim.ts).
 * Every message — discovery, connection, offers, V3 file transfers — travels as rendered
 * audio through simulated channels; nothing is passed between devices as an object.
 */
import { describe, expect, it } from 'vitest';
import { encodeLink, LinkType } from '../src/protocol/link/messages';
import { sha256 } from '../src/utils/hash';
import { toHex } from '../src/utils/bytes';
import { addNoise, biquad, randomBytes, resample, reverb } from './helpers';
import { connectPair, Mesh, scan, type MeshOptions } from './meshSim';

const T = 300000;
const terminal = ['complete', 'failed', 'cancelled', 'declined', 'skipped', 'interrupted'];

/** Count link messages of a type transmitted by a node (from its own timeline). */
function txCount(mesh: Mesh, i: number, name: string): number {
  return mesh.node(i).timeline.filter((e) => e.event === 'tx' && e.detail === name).length;
}

/** Offer files from a → b, accept on b, wait until every file settles. */
async function sendFiles(mesh: Mesh, a: number, b: number, files: Uint8Array[], maxSec = 120, accept = true) {
  const A = mesh.node(a);
  const B = mesh.node(b);
  const qids = await A.enqueue(files.map((bytes, k) => ({ name: `f${k}.bin`, mime: 'application/octet-stream', bytes })));
  const t0 = mesh.seconds;
  await mesh.run(() => B.snapshot().incomingOffer !== null || qids.every((q) => terminal.includes(A.snapshot().queue.find((x) => x.qid === q)!.state)), 40);
  if (B.snapshot().incomingOffer) {
    if (accept) B.acceptOffer();
    else B.declineOffer();
  }
  await mesh.run(() => qids.every((q) => terminal.includes(A.snapshot().queue.find((x) => x.qid === q)!.state)), maxSec);
  const seconds = mesh.seconds - t0;
  await mesh.idle(1); // let the batch's closing message play out
  const items = qids.map((q) => A.snapshot().queue.find((x) => x.qid === q)!);
  return { items, seconds };
}

async function verifiedOn(mesh: Mesh, i: number, bytes: Uint8Array): Promise<boolean> {
  const want = toHex(await sha256(bytes));
  for (const f of mesh.devices[i].files.values()) if (toHex(await sha256(f)) === want && f.length === bytes.length) return true;
  return false;
}

async function connected(o: Partial<MeshOptions> & { names?: string[] } = {}) {
  const mesh = new Mesh({ names: ['A', 'B'], ...o });
  mesh.node(1).setDiscoverable(true);
  await scan(mesh, 0);
  await connectPair(mesh, 0, 1);
  expect(mesh.node(0).state).toBe('connected');
  expect(mesh.node(1).state).toBe('connected');
  return mesh;
}

describe('V4 discovery (rendered audio)', () => {
  it('finds several devices; identical display names stay separate', async () => {
    const mesh = new Mesh({ names: ['Scanner', 'Phone', 'Phone', 'Hidden'] });
    for (const i of [1, 2]) mesh.node(i).setDiscoverable(true);
    await scan(mesh, 0);
    const s = mesh.node(0).snapshot();
    expect(s.nearby).toHaveLength(2); // the non-discoverable device stays silent
    expect(s.nearby.every((d) => d.name === 'Phone' && d.duplicateName && d.state === 'available')).toBe(true);
    expect(new Set(s.nearby.map((d) => d.rawId))).toEqual(new Set([mesh.node(1).id, mesh.node(2).id]));
    expect(s.nearby.every((d) => d.signal && d.signal.snrDb > 5)).toBe(true); // measured, labelled as signal quality
    expect(txCount(mesh, 3, 'DISCOVER_RESPONSE')).toBe(0);
    expect(s.metrics.discoveryDurationsMs[0]).toBeLessThan(15000);
  }, T);

  it('resolves response collisions with randomised slots and window backoff', async () => {
    // One slot forces both responders to collide in round 1.
    const mesh = new Mesh({ names: ['Scanner', 'B', 'C'], seed: 3, node: { timing: { discoverySlots: 1, maxDiscoveryRounds: 4 } } });
    mesh.node(1).setDiscoverable(true);
    mesh.node(2).setDiscoverable(true);
    await scan(mesh, 0, 60);
    const s = mesh.node(0).snapshot();
    expect(s.metrics.discoveryRounds).toBeGreaterThan(1);
    expect(s.metrics.collisionEvidence + s.metrics.discoveryResponsesHeard).toBeGreaterThan(0);
    expect(s.nearby.map((d) => d.name).sort()).toEqual(['B', 'C']);
    // Devices already heard are suppressed in later rounds (no duplicate responses needed).
    const respB = txCount(mesh, 1, 'DISCOVER_RESPONSE');
    const respC = txCount(mesh, 2, 'DISCOVER_RESPONSE');
    expect(respB + respC).toBeLessThanOrEqual(s.metrics.discoveryRounds * 2);
  }, T);

  it('works when responders cannot hear each other (hidden terminals)', async () => {
    const mesh = new Mesh({ names: ['Scanner', 'B', 'C'], seed: 11, channel: (f, t) => ((f === 1 && t === 2) || (f === 2 && t === 1) ? null : (x) => x) });
    mesh.node(1).setDiscoverable(true);
    mesh.node(2).setDiscoverable(true);
    await scan(mesh, 0, 60);
    expect(mesh.node(0).snapshot().nearby.map((d) => d.name).sort()).toEqual(['B', 'C']);
  }, T);

  it('repeated scans do not duplicate entries; cancellation stops at once', async () => {
    const mesh = new Mesh({ names: ['Scanner', 'B'] });
    mesh.node(1).setDiscoverable(true);
    await scan(mesh, 0);
    await scan(mesh, 0);
    const s = mesh.node(0).snapshot();
    expect(s.nearby).toHaveLength(1);
    expect(s.nearby[0].heard).toBeGreaterThanOrEqual(2);
    mesh.node(0).startScan();
    await mesh.run(() => false, 0.2);
    mesh.node(0).stopScan();
    expect(mesh.node(0).snapshot().scanning).toBeNull();
    const before = txCount(mesh, 0, 'DISCOVER');
    await mesh.idle(4);
    expect(txCount(mesh, 0, 'DISCOVER')).toBeLessThanOrEqual(before + 1); // at most the one already playing
  }, T);

  it('ignores corrupted discovery traffic and rotates a colliding temporary id', async () => {
    const mesh = new Mesh({ names: ['Scanner', 'B', 'C'] });
    mesh.node(1).setDiscoverable(true);
    // Garbage and truncated link payloads in valid frames.
    mesh.inject(2, new Uint8Array([4, 2, 0, 0, 0, 9, 1]));
    mesh.inject(2, new Uint8Array([4, 77, 1, 2, 3, 4]));
    await mesh.idle(3);
    expect(mesh.node(0).snapshot().nearby).toHaveLength(0);
    // Device B happens to hold the scanner's temporary id: it must pick a new one.
    const shared = mesh.node(0).id;
    (mesh.node(1) as unknown as { myId: number }).myId = shared;
    await scan(mesh, 0);
    expect(mesh.node(1).id).not.toBe(shared);
    expect(mesh.node(0).id).toBe(shared);
    expect(mesh.node(0).snapshot().nearby.map((d) => d.name)).toEqual(['B']);
  }, T);
});

describe('V4 connections (rendered audio)', () => {
  it('connects with consent, combining acceptance, capabilities, reports and session id', async () => {
    const mesh = await connected();
    const a = mesh.node(0).sessionContext!;
    const b = mesh.node(1).sessionContext!;
    await mesh.idle(1); // playback-complete bookkeeping of the last message
    expect(a.id).toBe(b.id);
    expect(a.peerId).toBe(mesh.node(1).id);
    expect(b.peerId).toBe(mesh.node(0).id);
    expect(a.caps).toEqual(b.caps);
    expect(a.reportFromPeer).not.toBeNull(); // B measured A's request burst
    expect(b.reportFromPeer).not.toBeNull(); // A measured B's accept burst (in CONFIRM)
    expect(b.confirmed).toBe(true);
    // One request, one accept, one confirm: three control messages.
    expect(txCount(mesh, 0, 'CONNECT_REQUEST')).toBe(1);
    expect(txCount(mesh, 1, 'CONNECT_ACCEPT')).toBe(1);
    expect(txCount(mesh, 0, 'CONNECT_CONFIRM')).toBe(1);
    expect(mesh.node(0).metrics.connectDurationsMs[0]).toBeLessThan(5000);
  }, T);

  it('decline, busy and requests addressed to another device', async () => {
    const mesh = new Mesh({ names: ['A', 'B', 'C'] });
    for (const i of [1, 2]) mesh.node(i).setDiscoverable(true);
    await scan(mesh, 0);
    // Decline.
    mesh.node(0).connect(mesh.node(1).id);
    await mesh.run(() => mesh.node(1).state === 'incoming', 20);
    expect(mesh.node(2).state).toBe('disconnected'); // C heard the request but it was not for C
    expect(mesh.node(2).timeline.some((e) => e.event === 'ignored' && e.detail?.startsWith('CONNECT_REQUEST'))).toBe(true);
    mesh.node(1).declineIncoming();
    await mesh.run(() => mesh.node(0).state === 'failed', 20);
    expect(mesh.node(0).snapshot().failure).toMatch(/declined/);
    // Busy: B connects to C, then A asks B.
    await connectPair(mesh, 2, 1);
    expect(mesh.node(1).state).toBe('connected');
    mesh.node(0).connect(mesh.node(1).id);
    await mesh.run(() => mesh.node(0).state === 'failed', 30);
    expect(mesh.node(0).snapshot().failure).toMatch(/busy/);
    expect(mesh.node(1).state).toBe('connected'); // undisturbed
  }, T);

  it('times out with bounded retries when nobody answers', async () => {
    const mesh = new Mesh({ names: ['A', 'B'], node: { timing: { requestRetryMs: 2500, maxRequestAttempts: 3 } } });
    mesh.node(1).setDiscoverable(true);
    await scan(mesh, 0);
    mesh.node(1).setDiscoverable(false); // B stops accepting requests
    mesh.node(0).connect(mesh.node(1).id);
    await mesh.run(() => mesh.node(0).state === 'failed', 60);
    expect(mesh.node(0).state).toBe('failed');
    expect(txCount(mesh, 0, 'CONNECT_REQUEST')).toBe(3);
    // B announced DEVICE_UNAVAILABLE when it stopped being discoverable: removed, or marked unresponsive.
    const entry = mesh.node(0).snapshot().nearby.find((d) => d.rawId === mesh.node(1).id);
    expect(!entry || entry.unresponsive).toBe(true);
    await mesh.idle(10);
    expect(txCount(mesh, 0, 'CONNECT_REQUEST')).toBe(3); // no indefinite retrying
  }, T);

  it('lost accept: the request is repeated, the decision repeated, the user prompted once', async () => {
    let bTx = 0;
    const mesh = new Mesh({ names: ['A', 'B'], dropTx: (from) => from === 1 && bTx++ === 1 }); // B's 2nd transmission (the ACCEPT) is lost
    mesh.node(1).setDiscoverable(true);
    await scan(mesh, 0);
    let prompts = 0;
    mesh.node(0).connect(mesh.node(1).id);
    await mesh.run(() => mesh.node(1).state === 'incoming', 20);
    prompts++;
    mesh.node(1).acceptIncoming();
    await mesh.run(() => mesh.node(0).state === 'connected' && mesh.node(1).state === 'connected', 40);
    expect(mesh.dropped).toBe(1);
    expect(mesh.node(0).state).toBe('connected');
    expect(txCount(mesh, 0, 'CONNECT_REQUEST')).toBeGreaterThanOrEqual(2);
    expect(txCount(mesh, 1, 'CONNECT_ACCEPT')).toBe(2);
    expect(prompts).toBe(1);
    expect(mesh.node(0).sessionContext!.id).toBe(mesh.node(1).sessionContext!.id);
  }, T);

  it('simultaneous requests: deterministic arbitration, one prompt, one session', async () => {
    const mesh = new Mesh({ names: ['A', 'B'] });
    mesh.node(0).setDiscoverable(true);
    mesh.node(1).setDiscoverable(true);
    await scan(mesh, 0);
    await scan(mesh, 1);
    mesh.node(0).connect(mesh.node(1).id);
    mesh.node(1).connect(mesh.node(0).id);
    const low = mesh.node(0).id < mesh.node(1).id ? 0 : 1;
    await mesh.run(() => mesh.node(low).state === 'incoming', 30);
    expect(mesh.node(low).state).toBe('incoming');
    expect(mesh.node(1 - low).state).toBe('requested');
    mesh.node(low).acceptIncoming();
    await mesh.run(() => mesh.node(0).state === 'connected' && mesh.node(1).state === 'connected', 30);
    expect(mesh.node(0).sessionContext!.id).toBe(mesh.node(1).sessionContext!.id);
  }, T);

  it('ignores spoofed session ids; disconnect ends the session on both sides and frees resources', async () => {
    const mesh = await connected({ names: ['A', 'B', 'Intruder'] });
    const A = mesh.node(0);
    const B = mesh.node(1);
    const sid = A.sessionContext!.id;
    // The intruder spoofs A's id with a wrong session id: B must not show an offer.
    mesh.inject(2, encodeLink({ from: A.id, msg: { type: LinkType.Offer, to: B.id, sessionId: sid ^ 1, offerId: 5, files: [{ transferId: 77, size: 10, name: 'x' }] } }), sid ^ 1);
    await mesh.idle(3);
    expect(B.snapshot().incomingOffer).toBeNull();
    expect(B.state).toBe('connected');
    const oldA = A.id;
    A.disconnect();
    await mesh.run(() => B.state === 'disconnected', 10);
    expect(B.state).toBe('disconnected');
    expect(A.state).toBe('disconnected');
    for (const n of [A, B]) {
      const s = n.snapshot();
      expect(s.session).toBeNull();
      expect(s.channel).toBe('free');
      expect(s.receiver).toBeNull();
    }
    expect(A.id).not.toBe(oldA); // temporary id rotated at the session boundary
  }, T);

  it('a withdrawn request removes the prompt', async () => {
    const mesh = new Mesh({ names: ['A', 'B'] });
    mesh.node(1).setDiscoverable(true);
    await scan(mesh, 0);
    mesh.node(0).connect(mesh.node(1).id);
    await mesh.run(() => mesh.node(1).state === 'incoming', 20);
    mesh.node(0).cancelConnect();
    await mesh.run(() => mesh.node(1).state === 'disconnected', 10);
    expect(mesh.node(1).snapshot().incomingRequest).toBeNull();
  }, T);
});

describe('V4 sessions and file sharing (rendered audio)', () => {
  it('queues files, verifies each one, and reuses the session (no rediscovery, no handshake, cached configuration)', async () => {
    const mesh = await connected();
    const files = [randomBytes(50, 1), randomBytes(1000, 2), randomBytes(3000, 3)];
    const linkFramesBefore = mesh.node(0).metrics.linkControlFrames;
    const { items } = await sendFiles(mesh, 0, 1, files);
    expect(items.map((i) => i.state)).toEqual(['complete', 'complete', 'complete']);
    for (const f of files) expect(await verifiedOn(mesh, 1, f)).toBe(true);
    expect(mesh.devices[0].files.size).toBe(0); // the sender never reassembles its own echo
    // One OFFER for the whole batch (no BATCH_DONE needed: every file was confirmed), and no
    // discovery or connection traffic.
    expect(mesh.node(0).metrics.linkControlFrames - linkFramesBefore).toBe(1);
    // A second batch right away is accepted (not BUSY): the receiver's settled batch is over.
    const again = await sendFiles(mesh, 0, 1, [randomBytes(60, 30)]);
    expect(again.items[0].state).toBe('complete');
    expect(again.items[0].cacheUsed).toBe(true);
    expect(mesh.node(1).timeline.filter((e) => e.event === 'tx' && e.detail === 'OFFER_REPLY')).toHaveLength(2);
    expect(txCount(mesh, 0, 'DISCOVER')).toBe(1);
    expect(txCount(mesh, 0, 'CONNECT_REQUEST')).toBe(1);
    expect(items[0].firstInSession).toBe(true);
    expect(items.slice(1).every((i) => !i.firstInSession)).toBe(true);
    expect(items[1].cacheUsed || items[2].cacheUsed).toBe(true);
    expect(items.every((i) => i.strategy !== 'full')).toBe(true);
    expect(mesh.node(0).metrics.sessionReuseEvents).toBe(3); // files 2, 3 and the second batch
    expect(mesh.node(1).snapshot().incoming.filter((x) => x.state === 'verified')).toHaveLength(4);
  }, T);

  it('bidirectional: either side sends in the same session; simultaneous offers are arbitrated', async () => {
    const mesh = await connected();
    const ab = randomBytes(400, 4);
    const ba = randomBytes(600, 5);
    const r1 = await sendFiles(mesh, 0, 1, [ab]);
    const r2 = await sendFiles(mesh, 1, 0, [ba]);
    expect(r1.items[0].state).toBe('complete');
    expect(r2.items[0].state).toBe('complete');
    expect(await verifiedOn(mesh, 1, ab)).toBe(true);
    expect(await verifiedOn(mesh, 0, ba)).toBe(true);
    // Both offer at the same moment.
    const x = randomBytes(200, 6);
    const y = randomBytes(300, 7);
    const qa = await mesh.node(0).enqueue([{ name: 'x', mime: '', bytes: x }]);
    const qb = await mesh.node(1).enqueue([{ name: 'y', mime: '', bytes: y }]);
    const done = () => terminal.includes(mesh.node(0).snapshot().queue.find((q) => q.qid === qa[0])!.state) && terminal.includes(mesh.node(1).snapshot().queue.find((q) => q.qid === qb[0])!.state);
    await mesh.run(() => {
      for (const n of [mesh.node(0), mesh.node(1)]) if (n.snapshot().incomingOffer) n.acceptOffer();
      return done();
    }, 120);
    expect(done()).toBe(true);
    expect(await verifiedOn(mesh, 1, x)).toBe(true);
    expect(await verifiedOn(mesh, 0, y)).toBe(true);
  }, T);

  it('declined offers deliver nothing; the active file and the rest of the queue can be cancelled', async () => {
    const mesh = await connected();
    const d = await sendFiles(mesh, 0, 1, [randomBytes(100, 8)], 30, false);
    expect(d.items[0].state).toBe('declined');
    expect(mesh.devices[1].files.size).toBe(0);
    const big = randomBytes(20000, 9);
    const small = randomBytes(80, 10);
    const qids = await mesh.node(0).enqueue([
      { name: 'big', mime: '', bytes: big },
      { name: 'small', mime: '', bytes: small },
      { name: 'later', mime: '', bytes: randomBytes(80, 11) },
    ]);
    await mesh.run(() => mesh.node(1).snapshot().incomingOffer !== null, 20);
    mesh.node(1).acceptOffer();
    await mesh.run(() => mesh.node(0).snapshot().queue.find((q) => q.qid === qids[0])!.acked > 0, 60);
    mesh.node(0).cancelActive();
    await mesh.run(() => mesh.node(0).snapshot().queue.find((q) => q.qid === qids[1])!.state === 'complete', 60);
    mesh.node(0).cancelQueue();
    await mesh.idle(5);
    const st = qids.map((q) => mesh.node(0).snapshot().queue.find((x) => x.qid === q)!.state);
    expect(st[0]).toBe('cancelled');
    expect(st[1]).toBe('complete');
    expect(['cancelled', 'complete']).toContain(st[2]);
    expect(await verifiedOn(mesh, 1, small)).toBe(true);
    expect(await verifiedOn(mesh, 1, big)).toBe(false);
    expect(mesh.node(1).snapshot().incoming.find((x) => x.name === 'big')!.state).toBe('cancelled');
    expect(txCount(mesh, 0, 'BATCH_DONE')).toBeGreaterThanOrEqual(1); // sent because not every file completed
    // Retry the cancelled file: same transfer id, new consent, delivered.
    mesh.node(0).retryItem(qids[0]);
    const r = await mesh.run(() => mesh.node(1).snapshot().incomingOffer !== null, 30);
    void r;
    mesh.node(1).acceptOffer();
    await mesh.run(() => mesh.node(0).snapshot().queue.find((q) => q.qid === qids[0])!.state === 'complete', 120);
    expect(await verifiedOn(mesh, 1, big)).toBe(true);
  }, T);

  it('recovers an interrupted transfer: bounded session check, then resume', async () => {
    // Silence both directions for 15 s once the transfer is under way (longer than V3's own POLL retries).
    let muteFrom = Infinity;
    const mute = (x: Float32Array, t0: number) => x.map((v, i) => (t0 + i / 48000 >= muteFrom && t0 + i / 48000 < muteFrom + 15 ? 0 : v));
    const mesh = await connected({ channel: () => mute, node: { maxPollRetries: 1 } });
    // Large enough for several feedback windows, so the outage hits the selective-repeat phase.
    const bytes = randomBytes(60000, 12);
    const [qid] = await mesh.node(0).enqueue([{ name: 'r.bin', mime: '', bytes }]);
    await mesh.run(() => mesh.node(1).snapshot().incomingOffer !== null, 20);
    mesh.node(1).acceptOffer();
    await mesh.run(() => mesh.node(0).snapshot().queue.find((q) => q.qid === qid)!.acked > 0, 90);
    expect(mesh.node(0).snapshot().queue[0].acked).toBeLessThan(mesh.node(0).snapshot().queue[0].packetCount);
    muteFrom = mesh.seconds + 0.5;
    await mesh.run(() => ['complete', 'failed'].includes(mesh.node(0).snapshot().queue.find((q) => q.qid === qid)!.state), 240);
    const s = mesh.node(0).snapshot();
    if (process.env.V4_DEBUG) console.log(muteFrom, s.timeline.map((e) => `${(e.t / 1000).toFixed(2)} ${e.event} ${e.detail ?? ''}`).join(' | '));
    expect(s.queue[0].state).toBe('complete');
    expect(await verifiedOn(mesh, 1, bytes)).toBe(true);
    expect(s.timeline.some((e) => e.event === 'reconnect-start')).toBe(true);
    expect(s.metrics.reconnectDurationsMs.length).toBeGreaterThanOrEqual(1);
    expect(s.session!.stats.reconnects).toBeGreaterThanOrEqual(1);
  }, T);

  it('gives up recovery after bounded attempts and keeps the session for a manual retry', async () => {
    let gone = false;
    const mesh = await connected({ channel: () => (x) => (gone ? new Float32Array(x.length) : x), node: { maxPollRetries: 1 } });
    const [qid] = await mesh.node(0).enqueue([{ name: 'g.bin', mime: '', bytes: randomBytes(20000, 13) }]);
    await mesh.run(() => mesh.node(1).snapshot().incomingOffer !== null, 20);
    mesh.node(1).acceptOffer();
    await mesh.run(() => mesh.node(0).snapshot().queue.find((q) => q.qid === qid)!.acked > 0, 60);
    gone = true;
    await mesh.run(() => mesh.node(0).state === 'interrupted' && !mesh.node(0).snapshot().timeline.every((e) => e.event !== 'reconnect-failed'), 120);
    expect(mesh.node(0).state).toBe('interrupted');
    expect(txCount(mesh, 0, 'SESSION_CHECK')).toBe(3);
    await mesh.idle(15);
    expect(txCount(mesh, 0, 'SESSION_CHECK')).toBe(3); // no indefinite retries
    expect(mesh.node(0).snapshot().session).not.toBeNull();
    expect(mesh.node(0).snapshot().queue[0].state).toBe('interrupted');
  }, T);

  it('cache invalidation and session expiry', async () => {
    const mesh = await connected({ node: { timing: { sessionIdleExpiryMs: 8000 } } });
    await sendFiles(mesh, 0, 1, [randomBytes(300, 14)]);
    const ctx = mesh.node(0).sessionContext!;
    expect(ctx.outCache?.params).toBeTruthy();
    // Age the cache beyond its validity: the next file must not use it.
    ctx.outCache!.at -= 20 * 60 * 1000;
    const r = await sendFiles(mesh, 0, 1, [randomBytes(300, 15)]);
    expect(r.items[0].state).toBe('complete');
    expect(r.items[0].cacheUsed).toBe(false);
    // Nothing heard for longer than the idle expiry → both sides expire the session.
    await mesh.idle(14);
    expect(mesh.node(0).state).toBe('expired');
    expect(mesh.node(1).state).toBe('expired');
  }, T);
});

describe('V4 in simulated rooms (rendered audio)', () => {
  it('noise, multipath, band-limiting, clock drift and latency: discover, connect, send both ways', async () => {
    let seed = 1;
    const room = (x: Float32Array) => {
      let y = biquad(x, 'lp', 9000, 0.7, 48000);
      y = biquad(y, 'hp', 300, 0.7, 48000);
      y = reverb(y, 48000, 0.25, 0.25, seed++);
      y = resample(y, 1 + 40e-6); // 40 ppm clock offset
      return addNoise(y.map((v) => v * 0.5), 0.004, seed++);
    };
    const mesh = new Mesh({ names: ['Laptop', 'Phone', 'Tablet'], channel: () => room, inputLatencyMs: 120, outputLatencyMs: 60 });
    mesh.node(1).setDiscoverable(true);
    mesh.node(2).setDiscoverable(true);
    await scan(mesh, 0, 60);
    expect(mesh.node(0).snapshot().nearby.map((d) => d.name).sort()).toEqual(['Phone', 'Tablet']);
    await connectPair(mesh, 0, 1, 60);
    expect(mesh.node(0).state).toBe('connected');
    const f1 = randomBytes(2000, 21);
    const f2 = randomBytes(700, 22);
    const r1 = await sendFiles(mesh, 0, 1, [f1], 180);
    const r2 = await sendFiles(mesh, 1, 0, [f2], 180);
    expect(r1.items[0].state).toBe('complete');
    expect(r2.items[0].state).toBe('complete');
    expect(await verifiedOn(mesh, 1, f1)).toBe(true);
    expect(await verifiedOn(mesh, 0, f2)).toBe(true);
    // The third device heard everything but reassembled nothing.
    expect(mesh.devices[2].files.size).toBe(0);
  }, T);
});
