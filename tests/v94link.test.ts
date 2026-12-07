/**
 * V9.4: hardware-adaptive, direction-specific link profiles; receive-only mode; the return-profile
 * search; applying a diagnostic result; discovery routing; response windows.
 *
 * PROTOCOL SIMULATION (tests/platformSim.ts): half duplex, 400 ms carrier-sense delay, and a
 * per-link hardware model (`passes`) that decides which transmit profiles a receiver can decode.
 * These tests show that the PROTOCOL finds and uses a working profile when one exists. They are
 * not physical results and say nothing about which profile real devices need.
 */
import { describe, expect, it } from 'vitest';
import { AcousticMedium, type SimTx } from './platformSim';
import { appAirtimeMs, APP_LEAD_MAX_MS } from '../src/platform/air';
import { AppKind, encodeApp, type AppFrame } from '../src/platform/appFrame';
import {
  adoptProfile, decodeProfile, DEFAULT_LINK_PREFS, encodeProfile, ladderIndex, LEAD_OPTIONS_MS, memoryLinkStore, profileLabel, profilePermitted, profileTier, txLadder,
  type LinkEnv, type LinkPrefs, type TxProfile,
} from '../src/platform/linkProfile';
import {
  CHECK_TURNAROUND_MS, HELLO_REPLY_MIN_MS, HELLO_REPLY_SPREAD_MS, HW_TURNAROUND_MS, MAX_RESPONSE_WINDOW_MS, MIC_RELEASE_OVERHEAD_MS, PlatformNode, RESPONSE_GUARD_MS, TRAIN_WINDOW_MS, TX_LEVELS,
  type RxEvent, type TxEvent,
} from '../src/platform/node';
import { Cap, decodeDiag, decodeLink, encodeDiag, encodeHello, encodeLink, encodeProbe, HelloOp, LinkOp } from '../src/platform/payloads';

const A = 0xa0000001, B = 0xb0000002;

interface Side { prefs: LinkPrefs; env: LinkEnv; store: ReturnType<typeof memoryLinkStore>; rx: RxEvent[]; tx: TxEvent[]; selfHeard: number }

function side(prefs: Partial<LinkPrefs>, canRelease: boolean, store = memoryLinkStore()): Side {
  return { prefs: { ...DEFAULT_LINK_PREFS, ...prefs }, env: { canRelease }, store, rx: [], tx: [], selfHeard: 0 };
}

function opts(s: Side) {
  return {
    discoverable: true,
    link: {
      prefs: () => s.prefs,
      env: () => s.env,
      store: s.store,
      rxMask: () => 0xff,
      adopt: (p: TxProfile, source: 'exchange' | 'diagnostic' | 'manual') => { s.prefs = adoptProfile(s.prefs, s.env, p, source, 1_750_000_000_000); },
    },
    onRxEvent: (e: RxEvent) => { s.rx.push(e); },
    onTxEvent: (e: TxEvent) => { s.tx.push(e); },
    onSelfHeard: () => { s.selfHeard++; },
  };
}

/** Laptop A (no automatic microphone release) and phone B (Android: release available). */
function pair(seed: number, o: { a?: Partial<LinkPrefs>; b?: Partial<LinkPrefs>; sa?: Side; sb?: Side } = {}) {
  const m = new AcousticMedium(seed);
  m.halfDuplex = true;
  m.senseDelayMs = 400;
  const sa = o.sa ?? side(o.a ?? {}, false);
  const sb = o.sb ?? side(o.b ?? {}, true);
  const a = m.add({ id: A, name: 'Laptop', pos: [0, 0], opts: opts(sa) });
  const b = m.add({ id: B, name: 'Phone', pos: [1.5, 0], opts: opts(sb) });
  return { m, a, b, sa, sb };
}

const fromB = (m: AcousticMedium) => m.sent.filter((x) => x.from === B);
const fromA = (m: AcousticMedium) => m.sent.filter((x) => x.from === A);
const received = (n: PlatformNode) => [...n.conversations.values()].flatMap((c) => c.messages.filter((x) => !x.outgoing).map((x) => x.text));
/** The laptop decodes the phone only when `ok(tx)`; every other link is perfect. */
const phoneToLaptop = (m: AcousticMedium, ok: (tx: SimTx) => boolean) => { m.passes = (tx, to) => !(tx.from === B && to === A) || ok(tx); };

describe('V9.4 profiles: ladder, codec, consent', () => {
  it('the first three ladder entries are exactly the V9.3 levels; later ones exist only where allowed', () => {
    const base = txLadder({ ...DEFAULT_LINK_PREFS, micRelease: 'never' }, { canRelease: false });
    expect(base.map((p) => [p.channel, p.robust])).toEqual(TX_LEVELS.map((l) => [l.channel, l.robust]));
    expect(base).toHaveLength(3);
    const android = txLadder(DEFAULT_LINK_PREFS, { canRelease: true });
    expect(android.slice(0, 3)).toEqual(base);
    expect(android.slice(3)).toEqual([{ channel: 0, robust: true, micRelease: true }, { channel: 1, robust: true, micRelease: true }]);
    // No compatibility band without consent, on any system.
    expect(android.every((p) => profileTier(p) === 'quiet')).toBe(true);
    expect(txLadder(DEFAULT_LINK_PREFS, { canRelease: false })).toEqual(base);
    const hf = txLadder({ ...DEFAULT_LINK_PREFS, allowHf: true }, { canRelease: false });
    expect(hf.slice(3).map((p) => p.channel)).toEqual([4, 5, 6]);
    const all = txLadder({ ...DEFAULT_LINK_PREFS, allowHf: true, allowAudible: true }, { canRelease: false });
    expect(all.at(-1)).toEqual({ channel: 7, robust: true });
    expect(profileTier(all.at(-1)!)).toBe('audible');
  });

  it('every profile survives the one-byte wire codec', () => {
    for (const channel of [0, 1, 2, 3, 4, 5, 6, 7]) for (const robust of [false, true]) for (const micRelease of [false, true]) for (const direct of [false, true]) for (const leadMs of LEAD_OPTIONS_MS) {
      const p: TxProfile = { channel, robust, ...(micRelease ? { micRelease: true } : {}), ...(leadMs !== 80 ? { leadMs } : {}), ...(direct ? { direct: true } : {}) };
      expect(decodeProfile(encodeProfile(p))).toEqual(p);
    }
  });

  it('a compatibility profile is never permitted without the matching consent, and labels name the tier', () => {
    expect(profilePermitted({ channel: 5, robust: true }, DEFAULT_LINK_PREFS)).toBe(false);
    expect(profilePermitted({ channel: 5, robust: true }, { ...DEFAULT_LINK_PREFS, allowHf: true })).toBe(true);
    expect(profilePermitted({ channel: 7, robust: true }, { ...DEFAULT_LINK_PREFS, allowHf: true })).toBe(false);
    expect(profilePermitted({ channel: 7, robust: true }, { ...DEFAULT_LINK_PREFS, allowAudible: true })).toBe(true);
    expect(profilePermitted({ channel: 0, robust: true, micRelease: true }, { ...DEFAULT_LINK_PREFS, micRelease: 'never' })).toBe(false);
    expect(profileLabel({ channel: 0, robust: true })).toMatch(/^Quiet, 18\.5–20 kHz/);
    expect(profileLabel({ channel: 4, robust: true })).toMatch(/^High-frequency compatibility, 16\.5–18 kHz/);
    expect(profileLabel({ channel: 7, robust: true })).toMatch(/^Audible compatibility, 2\.25–3\.75 kHz/);
    expect(profileLabel({ channel: 1, robust: true, micRelease: true, leadMs: 300, direct: true })).toBe('Quiet, 17.5–19 kHz, robust, microphone released while sending, 300 ms wake-up, direct file player');
  });

  it('adopting a validated profile keeps the device-specific parts and never changes consent', () => {
    const env = { canRelease: false };
    const p: TxProfile = { channel: 2, robust: true, micRelease: true, leadMs: 250, direct: true };
    const next = adoptProfile(DEFAULT_LINK_PREFS, env, p, 'diagnostic', 5);
    expect(next.leadMs).toBe(250);
    expect(next.direct).toBe(true);
    expect(next.micRelease).toBe('always'); // evidence, on a system that would not try release by itself
    expect(next.allowHf).toBe(false);
    expect(next.allowAudible).toBe(false);
    expect(next.bootstrap).toMatchObject({ channel: 2, robust: true, micRelease: true, leadMs: 250, direct: true, source: 'diagnostic' });
    // The validated profile is a candidate even though 19–20 kHz is not in the automatic ladder.
    const lad = txLadder(next, { canRelease: true });
    expect(ladderIndex(lad, p)).toBeGreaterThanOrEqual(0);
  });

  it('DIAG and LINK payloads round-trip; a DIAG frame with an altered pattern is flagged', () => {
    const d = { run: 0xbeef, step: 2, index: 0x11, elapsedMs: 123456, profile: encodeProfile({ channel: 4, robust: true, leadMs: 300 }), flags: 9, amplitude: 70 };
    const bytes = encodeDiag(d);
    expect(decodeDiag(bytes)).toEqual({ ...d, intact: true });
    const bad = bytes.slice();
    bad[bad.length - 1] ^= 1;
    expect(decodeDiag(bad)?.intact).toBe(false);
    expect(decodeDiag(new Uint8Array([9, 9]))).toBeNull();
    const offer = { op: LinkOp.Offer, seq: 7, k: 1, n: 3, remainingMs: 1840, profile: 0x19 };
    const reportMsg = { op: LinkOp.Report, seq: 7, heardMask: 0b110, bestK: 1, snrDb: -3, rxMask: 0xff };
    const set = { op: LinkOp.Set, profile: 0x8a, snrDb: 21, rxMask: 0x7f };
    for (const x of [offer, reportMsg, set]) expect(decodeLink(encodeLink(x))).toEqual(x);
    expect(decodeLink(encodeLink({ ...offer, k: 3 }))).toBeNull(); // k must be below n
  });
});

describe('V9.4 receive-only mode', () => {
  it('a silent device transmits nothing at all, yet still receives and registers what it hears', async () => {
    const { m, a, b, sa } = pair(900);
    a.setSilent(true);
    const ann = b.announce();
    await m.clock.run(20_000);
    await ann;
    expect(a.peers.get(B)?.name).toBe('Phone'); // heard and registered
    const msg = b.sendText(A, 'are you there');
    await m.clock.run(60_000);
    expect((await msg).state).toBe('unconfirmed'); // no acknowledgement was sent
    expect(received(a)).toEqual(['are you there']); // still received and processed
    await expect(a.announce()).rejects.toThrow(/receive-only/);
    await expect(a.sendProbe()).rejects.toThrow(/receive-only/);
    await m.clock.run(70_000);
    expect(fromA(m)).toHaveLength(0);
    expect(a.stats.suppressed).toBeGreaterThan(0);
    expect(sa.tx.every((e) => e.phase === 'suppressed')).toBe(true);
    expect(a.isSilent).toBe(true);
  }, 60_000);

  it('a silent device answers neither a connection check nor a return-profile offer; leaving the mode restores everything', async () => {
    const { m, a, b } = pair(901);
    const first = b.announce();
    await m.clock.run(20_000);
    await first;
    expect(a.linkState(B).state).toBe('connected');
    a.setSilent(true);
    const before = fromA(m).length;
    const check = b.checkConnection(A);
    await m.clock.run(60_000);
    expect((await check).state).not.toBe('connected');
    expect(fromA(m).length).toBe(before);
    a.setSilent(false);
    const msg = b.sendText(A, 'back');
    await m.clock.run(100_000);
    expect((await msg).state).toBe('delivered');
    expect(fromA(m).length).toBeGreaterThan(before);
  }, 60_000);

  it('a ranging request is not answered in receive-only mode (the answer is a sound too)', async () => {
    const m = new AcousticMedium(902);
    const a = m.add({ id: A, name: 'Laptop', pos: [0, 0], opts: { discoverable: true }, capture: { startSec: 0, ppm: 0 } });
    const b = m.add({ id: B, name: 'Phone', pos: [1.5, 0], opts: { discoverable: true }, capture: { startSec: 0, ppm: 0 } });
    const ann = b.announce();
    await m.clock.run(20_000);
    await ann;
    a.setSilent(true);
    const run = b.measureDistance(A, 1).catch(() => null);
    await m.clock.run(60_000);
    await run;
    expect(m.chirps.filter((c) => c.from === A)).toHaveLength(0);
    expect(fromA(m).filter((x) => x.at > 20_000)).toHaveLength(0);
  }, 60_000);
});

describe('V9.4 return-profile search (asymmetric links)', () => {
  it('the phone is decoded only with its microphone released: mutual discovery succeeds without any user action', async () => {
    const { m, a, b, sb } = pair(910);
    phoneToLaptop(m, (tx) => tx.micRelease);
    const ann = a.announce();
    await m.clock.run(40_000);
    await ann;
    expect(a.linkState(B).state).toBe('connected');
    expect(b.linkState(A).state).toBe('connected');
    // Direction-specific: the phone releases its microphone; the laptop keeps its ordinary profile.
    expect(b.txFor(A)).toMatchObject({ channel: 0, robust: true, micRelease: true });
    expect(a.txFor(B).level).toBe(0);
    expect(a.txFor(B).micRelease).toBeUndefined();
    expect(fromA(m).every((x) => !x.micRelease && x.channel <= 1)).toBe(true);
    // Remembered for this peer, and as this device's validated profile.
    expect(b.storedLink(A)?.tx).toMatchObject({ channel: 0, robust: true, micRelease: true });
    expect(sb.prefs.bootstrap).toMatchObject({ channel: 0, micRelease: true, source: 'exchange' });
    // Bounded: two answers, ONE train of the four quiet candidates sent back to back, one introduction.
    const hello = fromB(m).filter((x) => x.kind === AppKind.Hello);
    const link = fromB(m).filter((x) => x.kind === AppKind.Link);
    expect(hello).toHaveLength(3);
    expect(link.map((x) => [x.channel, x.micRelease])).toEqual([[0, false], [1, false], [0, true], [1, true]]);
    // Nothing of this device played between two offers (the report is timed from the train's length).
    const i0 = fromB(m).indexOf(link[0]);
    expect(fromB(m).slice(i0, i0 + 4)).toEqual(link);
    expect(link[3].at - link[0].at).toBeLessThan(TRAIN_WINDOW_MS);
    // The laptop learned the phone's name from the introduction sent on the validated profile.
    expect(a.peers.get(B)?.name).toBe('Phone');
    expect(hello[2].micRelease).toBe(true);
    // The laptop's search for devices reported the phone.
    expect((await ann).answered).toEqual([B]);
  }, 60_000);

  it('then messages are delivered and confirmed in both directions, each on its own profile', async () => {
    const { m, a, b } = pair(911);
    phoneToLaptop(m, (tx) => tx.micRelease);
    const ann = a.announce();
    await m.clock.run(40_000);
    await ann;
    const mark = m.sent.length;
    const ab = ['one', 'two', 'three'].map((t) => a.sendText(B, t));
    await m.clock.run(120_000);
    const ba = ['eins', 'zwei'].map((t) => b.sendText(A, t));
    await m.clock.run(220_000);
    expect((await Promise.all([...ab, ...ba])).map((x) => x.state)).toEqual(Array(5).fill('delivered'));
    expect(received(b)).toEqual(['one', 'two', 'three']);
    expect(received(a)).toEqual(['eins', 'zwei']);
    const later = m.sent.slice(mark);
    // Every frame the phone addressed to the laptop (messages AND acknowledgements) used the validated profile.
    expect(later.filter((x) => x.from === B && x.dst === A).every((x) => x.micRelease)).toBe(true);
    expect(later.filter((x) => x.from === B && x.kind === AppKind.Ack).length).toBeGreaterThanOrEqual(3);
    expect(later.filter((x) => x.from === A).every((x) => !x.micRelease)).toBe(true);
  }, 120_000);

  it('quiet bands fail in the reverse direction and consent is missing: nothing more perceptible is ever transmitted', async () => {
    const { m, a, b } = pair(912);
    phoneToLaptop(m, (tx) => tx.channel >= 4 && tx.channel <= 6);
    const ann = a.announce();
    await m.clock.run(60_000);
    await ann;
    expect(fromB(m).every((x) => x.channel <= 3)).toBe(true);
    expect(a.peers.has(B)).toBe(false); // the laptop never decoded the phone
    // Not a connection, and the reason is stated (an explicit connection test then says "One-way").
    const st = b.linkState(A);
    expect(st.state).toBe('discovered');
    expect(st.detail).toMatch(/no return-link profile has been validated/);
    expect(st.detail).not.toMatch(/closer|volume/);
    // A new search for devices on the laptop is answered by the same bounded sequence: at most one
    // more train of the quiet candidates, and still nothing on a more perceptible band.
    const before = fromB(m).filter((x) => x.kind === AppKind.Link).length;
    expect(before).toBe(4);
    const again = a.announce();
    await m.clock.run(130_000);
    await again;
    expect(fromB(m).filter((x) => x.kind === AppKind.Link).length - before).toBeLessThanOrEqual(4);
    expect(fromB(m).every((x) => x.channel <= 3)).toBe(true);
    const check = b.checkConnection(A);
    await m.clock.run(m.clock.t + 40_000);
    const tested = await check;
    expect(tested.state).toBe('one-way');
    expect(tested.label).toMatch(/return link unavailable/);
    expect(tested.detail).toMatch(/no return-link profile has been validated/);
    expect(fromB(m).every((x) => x.channel <= 3)).toBe(true);
  }, 60_000);

  it('the same link with High-frequency compatibility allowed on the phone: the search finds it; the laptop stays on its quiet band', async () => {
    const { m, a, b } = pair(913, { b: { allowHf: true } });
    phoneToLaptop(m, (tx) => tx.channel >= 4 && tx.channel <= 6);
    const ann = a.announce();
    await m.clock.run(60_000);
    await ann;
    expect(a.linkState(B).state).toBe('connected');
    expect(b.linkState(A).state).toBe('connected');
    expect(profileTier(b.txFor(A))).toBe('hf');
    expect(b.txFor(A).channel).toBe(4); // the highest compatibility band that was decoded
    expect(profileTier(a.txFor(B))).toBe('quiet');
    // The quiet candidates were tried first.
    const firstHf = fromB(m).findIndex((x) => x.channel >= 4);
    expect(fromB(m).slice(0, firstHf).filter((x) => x.kind === AppKind.Link).length).toBeGreaterThanOrEqual(1);
    // The laptop knows on which channel it decodes the phone (shown as the receiving mode).
    expect(a.peers.get(B)?.rxChannel).toBe(4);
  }, 60_000);

  it('quiet and high-frequency fail but audible works: used only with Audible compatibility allowed', async () => {
    const without = pair(914, { b: { allowHf: true } });
    phoneToLaptop(without.m, (tx) => tx.channel === 7);
    const p1 = without.a.announce();
    await without.m.clock.run(60_000);
    await p1;
    expect(fromB(without.m).some((x) => x.channel === 7)).toBe(false);
    expect(without.b.linkState(A).state).toBe('discovered');
    expect(without.b.linkState(A).detail).toMatch(/no return-link profile has been validated/);

    const withIt = pair(915, { b: { allowHf: true, allowAudible: true } });
    phoneToLaptop(withIt.m, (tx) => tx.channel === 7);
    const p2 = withIt.a.announce();
    await withIt.m.clock.run(80_000);
    await p2;
    expect(withIt.b.linkState(A).state).toBe('connected');
    expect(profileTier(withIt.b.txFor(A))).toBe('audible');
    expect(profileLabel(withIt.b.txFor(A))).toMatch(/^Audible compatibility/);
    // Quiet first, then high-frequency, then audible.
    const tiers = fromB(withIt.m).filter((x) => x.kind === AppKind.Link).map((x) => (x.channel <= 3 ? 0 : x.channel <= 6 ? 1 : 2));
    expect([...tiers].sort((x, y) => x - y)).toEqual(tiers);
  }, 90_000);

  it('Test connection: a repeated check is answered with every quiet candidate back to back, and the check succeeds', async () => {
    const { m, a, b } = pair(916);
    // The laptop has heard the phone before (its announcement), but decodes it only with the microphone released.
    phoneToLaptop(m, (tx) => tx.micRelease || tx.kind === AppKind.Hello && tx.dst === 0);
    const ann = b.announce();
    await m.clock.run(25_000);
    await ann;
    expect(a.peers.has(B)).toBe(true);
    expect(a.linkState(B).state).not.toBe('connected');
    const mark = fromB(m).length;
    const check = a.checkConnection(B);
    await m.clock.run(80_000);
    expect((await check).state).toBe('connected');
    expect(b.linkState(A).state).toBe('connected');
    expect(b.txFor(A).micRelease).toBe(true);
    const train = fromB(m).slice(mark).filter((x) => x.kind === AppKind.Link);
    expect(train.length).toBeGreaterThanOrEqual(2);
    // The whole train fits the window the checking device keeps free.
    const span = train.at(-1)!.at - train[0].at;
    expect(span).toBeLessThan(TRAIN_WINDOW_MS);
  }, 60_000);

  it('a stored return profile is used for the first answer after a restart: no search is needed', async () => {
    const first = pair(917);
    phoneToLaptop(first.m, (tx) => tx.micRelease);
    const p1 = first.a.announce();
    await first.m.clock.run(40_000);
    await p1;
    expect(first.b.storedLink(A)).not.toBeNull();
    // New session, same stored state on the phone.
    const second = pair(918, { sb: side(first.sb.prefs, true, first.sb.store) });
    phoneToLaptop(second.m, (tx) => tx.micRelease);
    const p2 = second.a.announce();
    await second.m.clock.run(30_000);
    const r = await p2;
    expect(r.answered).toEqual([B]);
    expect(fromB(second.m).filter((x) => x.kind === AppKind.Link)).toHaveLength(0);
    expect(fromB(second.m).every((x) => x.micRelease)).toBe(true);
    expect(second.a.linkState(B).state).toBe('connected');
  }, 60_000);

  it('a V9.3 device (no LinkAdapt capability) gets the V9.3 behaviour: two answers, no LINK frames', async () => {
    const { m, b } = pair(919);
    const X = 0xc0000003;
    const hello: AppFrame = { kind: AppKind.Hello, secure: false, src: X, dst: 0, chan: 0, id: 77, payload: encodeHello({ op: HelloOp.Announce, caps: Cap.Messaging | Cap.LinkCheck, name: 'Old phone', deviceId: null }) };
    await b.receive(encodeApp(hello), { snrDb: 20, band: 'near' });
    await m.clock.run(60_000);
    const toX = fromB(m).filter((x) => x.dst === X);
    expect(toX.filter((x) => x.kind === AppKind.Hello).length).toBeLessThanOrEqual(2);
    expect(toX.some((x) => x.kind === AppKind.Link)).toBe(false);
    expect(toX.every((x) => !x.micRelease)).toBe(true);
  }, 30_000);
});

describe('V9.4 applying the result of a receive test (LINK Set)', () => {
  it('a profile outside the automatic ladder (19–20 kHz) is applied and acknowledged WITH it: "delivered" proves the return direction', async () => {
    const { m, a, b, sb } = pair(920);
    phoneToLaptop(m, (tx) => tx.channel === 2 || tx.kind === AppKind.Diag);
    // The laptop decoded the phone's test frames (that is how it knows the phone at all).
    b.setDiagConsent(null);
    const test = b.sendDiag({ run: 5, step: 2, index: 0, elapsedMs: 0, flags: 0, amplitude: 70 }, { channel: 2, robust: true });
    await m.clock.run(5_000);
    await test;
    expect(a.diagRx).toHaveLength(1);
    expect(a.diagRx[0]).toMatchObject({ from: B, run: 5, band: 'high', intact: true });
    expect(a.peers.has(B)).toBe(true); // registry updated from a test frame alone
    const sent = a.sendLinkResult(B, { channel: 2, robust: true }, 19);
    await m.clock.run(60_000);
    expect(await sent).toBe('delivered');
    expect(b.txFor(A)).toMatchObject({ channel: 2, robust: true });
    expect(sb.prefs.bootstrap).toMatchObject({ channel: 2, source: 'diagnostic' });
    expect(a.linkState(B).state).toBe('connected');
    expect(b.linkState(A).state).toBe('connected');
    const msg = b.sendText(A, 'now it works');
    await m.clock.run(120_000);
    expect((await msg).state).toBe('delivered');
    expect(received(a)).toEqual(['now it works']);
    expect(a.peers.get(B)?.name).toBe('Phone'); // introduced on the validated profile
  }, 60_000);

  it('a result that needs a compatibility mode is NOT applied without consent on the transmitting device, and is not acknowledged', async () => {
    const { m, a, b, sb } = pair(921);
    phoneToLaptop(m, (tx) => tx.channel === 5 || tx.kind === AppKind.Diag);
    b.setDiagConsent({ hf: true, audible: false }); // consent for the TEST only
    const test = b.sendDiag({ run: 6, step: 2, index: 0, elapsedMs: 0, flags: 8, amplitude: 70 }, { channel: 5, robust: true });
    await m.clock.run(5_000);
    await test;
    b.setDiagConsent(null);
    const mark = fromB(m).length;
    const sent = a.sendLinkResult(B, { channel: 5, robust: true }, 15);
    await m.clock.run(90_000);
    expect(await sent).toBe('unconfirmed');
    expect(fromB(m).slice(mark).some((x) => x.channel >= 4)).toBe(false); // nothing was transmitted on the compatibility band
    expect(b.peers.get(A)?.suggested).toEqual({ channel: 5, robust: true });
    expect(b.linkState(A).detail).toMatch(/not enabled here/);
    expect(sb.prefs.allowHf).toBe(false);
    // The user allows it explicitly: now it is applied and used.
    sb.prefs = { ...sb.prefs, allowHf: true };
    expect(b.acceptSuggested(A)).toBe(true);
    const check = b.checkConnection(A);
    await m.clock.run(140_000);
    expect((await check).state).toBe('connected');
    expect(profileTier(b.txFor(A))).toBe('hf');
  }, 60_000);

  it('test frames on a compatibility band cannot be sent without consent for the run', async () => {
    const { b } = pair(922);
    await expect(b.sendDiag({ run: 1, step: 1, index: 0, elapsedMs: 0, flags: 0, amplitude: 70 }, { channel: 5, robust: true })).rejects.toThrow(/High-frequency compatibility mode is not enabled/);
    await expect(b.sendDiag({ run: 1, step: 1, index: 0, elapsedMs: 0, flags: 0, amplitude: 70 }, { channel: 7, robust: true })).rejects.toThrow(/Audible compatibility mode is not enabled/);
    b.setDiagConsent({ hf: true, audible: false });
    await expect(b.sendDiag({ run: 1, step: 1, index: 0, elapsedMs: 0, flags: 0, amplitude: 70 }, { channel: 7, robust: true })).rejects.toThrow(/Audible/);
  });
});

describe('V9.4 discovery routing and the event log hooks', () => {
  it('every decoded frame gets exactly one outcome: accepted, own, malformed, duplicate, not-for-me, auth-failed', async () => {
    const { a, sa } = pair(930);
    const hello = (id: number): AppFrame => ({ kind: AppKind.Hello, secure: false, src: B, dst: 0, chan: 0, id, payload: encodeHello({ op: HelloOp.Announce, caps: Cap.Messaging | Cap.LinkCheck | Cap.LinkAdapt, name: 'Phone', deviceId: null }) });
    a.setSilent(true); // routing only: no answers
    await a.receive(encodeApp(hello(1)), { snrDb: 17, band: 'compat', levelDb: -41 });
    expect(sa.rx.at(-1)).toMatchObject({ outcome: 'accepted', kind: AppKind.Hello, src: B, band: 'compat', snrDb: 17, levelDb: -41, hello: HelloOp.Announce });
    expect(a.peers.get(B)).toMatchObject({ name: 'Phone', rxChannel: 1 });
    await a.receive(encodeApp(hello(1)), { band: 'compat' });
    expect(sa.rx.at(-1)?.outcome).toBe('duplicate');
    await a.receive(encodeApp({ kind: AppKind.Probe, secure: false, src: A, dst: 0, chan: 0, id: 9, payload: encodeProbe(3) }), { band: 'near' });
    expect(sa.rx.at(-1)?.outcome).toBe('own');
    expect(sa.selfHeard).toBe(1);
    expect(a.stats.selfHeard).toBe(1);
    await a.receive(new Uint8Array([1, 2, 3]), { band: 'near' });
    expect(sa.rx.at(-1)?.outcome).toBe('malformed');
    await a.receive(encodeApp({ kind: AppKind.Probe, secure: false, src: B, dst: 0x12345678, chan: 0, id: 10, payload: encodeProbe(4) }), { band: 'near' });
    expect(sa.rx.at(-1)?.outcome).toBe('not-for-me');
    // A valid frame whose discovery payload does not parse is rejected, and says so.
    await a.receive(encodeApp({ kind: AppKind.Hello, secure: false, src: B, dst: 0, chan: 0, id: 11, payload: new Uint8Array([200, 1]) }), { band: 'near' });
    expect(sa.rx.at(-1)?.outcome).toBe('malformed');
    expect(sa.rx).toHaveLength(6);
  });

  it('transmissions are reported from queueing to the end of playback with their real profile and air time', async () => {
    const { m, a, sa } = pair(931);
    const ann = a.announce();
    await m.clock.run(20_000);
    await ann;
    const first = sa.tx.filter((e) => e.seq === sa.tx[0].seq).map((e) => e.phase);
    expect(first).toEqual(['queued', 'started', 'played']);
    const q = sa.tx[0];
    expect(q.kind).toBe(AppKind.Hello);
    expect(q.profile).toEqual({ channel: 0, robust: false });
    expect(q.bandLabel).toMatch(/18\.5/);
    expect(q.modeName).toMatch(/DBPSK/);
    expect(q.airMs).toBeGreaterThan(600);
    expect(q.airMs).toBeLessThan(1200);
  }, 30_000);
});

describe('V9.4 response windows are built from the real encoded air time', () => {
  it('the longest answer (24-byte name, device id, 300 ms wake-up, hardware turnaround) fits every window, below the 4.5 s cap', () => {
    const longest: AppFrame = { kind: AppKind.Hello, secure: false, src: B, dst: A, chan: 0, id: 1, payload: encodeHello({ op: HelloOp.Reply, caps: 255, name: 'x'.repeat(24), deviceId: new Uint8Array(8) }) };
    for (const channel of [0, 1, 4, 5, 6, 7]) {
      const air = appAirtimeMs(longest, { channel, robust: true, leadMs: APP_LEAD_MAX_MS });
      const announceWindow = HELLO_REPLY_MIN_MS + HELLO_REPLY_SPREAD_MS + air + HW_TURNAROUND_MS + RESPONSE_GUARD_MS;
      const checkWindow = CHECK_TURNAROUND_MS + air + HW_TURNAROUND_MS + RESPONSE_GUARD_MS;
      expect(air).toBeGreaterThan(1000); // a robust HELLO really is longer than a second with the long pilot
      expect(announceWindow).toBeLessThanOrEqual(MAX_RESPONSE_WINDOW_MS);
      expect(checkWindow).toBeLessThanOrEqual(MAX_RESPONSE_WINDOW_MS);
    }
    expect(MIC_RELEASE_OVERHEAD_MS).toBeLessThanOrEqual(HW_TURNAROUND_MS + RESPONSE_GUARD_MS);
  });

  it('slow answers (300 ms wake-up AND microphone release) are still inside the sender’s window: three quick messages all confirmed', async () => {
    const { m, a, b } = pair(940, { b: { leadMs: 300, micRelease: 'always' } });
    phoneToLaptop(m, (tx) => tx.micRelease && tx.leadMs === 300);
    const ann = a.announce();
    await m.clock.run(40_000);
    await ann;
    expect(a.linkState(B).state).toBe('connected');
    const sends = ['one', 'two', 'three'].map((t) => a.sendText(B, t));
    await m.clock.run(160_000);
    expect((await Promise.all(sends)).map((x) => x.state)).toEqual(['delivered', 'delivered', 'delivered']);
    expect(received(b)).toEqual(['one', 'two', 'three']);
    // No acknowledgement was lost to a collision with the laptop's next message.
    const lostAcks = m.delivered.filter((d) => d.from === B && d.to === A && d.kind === AppKind.Ack && d.lost && d.reason !== 'hardware model');
    expect(lostAcks).toHaveLength(0);
  }, 120_000);
});
