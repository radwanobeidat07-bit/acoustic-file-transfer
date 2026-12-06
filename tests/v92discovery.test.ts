/**
 * V9.2 discovery and two-way connection verification.
 * PROTOCOL SIMULATION with half duplex (a device cannot decode while it transmits), plus one
 * WAVEFORM run (real rendered audio decoded by the full receiver). Not a physical result.
 */
import { describe, expect, it } from 'vitest';
import { AcousticMedium } from './platformSim';
import { AppKind, encodeApp } from '../src/platform/appFrame';
import { Cap, encodeHello, HelloOp } from '../src/platform/payloads';

const A = 0xa0000001, B = 0xb0000002, C = 0xc0000003;

function pair(seed: number, o: { halfDuplex?: boolean } = {}) {
  const m = new AcousticMedium(seed);
  m.halfDuplex = o.halfDuplex ?? true;
  const a = m.add({ id: A, name: 'Laptop', pos: [0, 0], opts: { discoverable: true } });
  const b = m.add({ id: B, name: 'Phone', pos: [1.5, 0], opts: { discoverable: true } });
  return { m, a, b };
}

describe('V9.2 discovery and two-way verification (protocol simulation, half duplex)', () => {
  it('one announcement: the announcer and the replier both end "Connected"', async () => {
    const { m, a, b } = pair(201);
    const p = a.announce();
    await m.clock.run(15_000);
    const r = await p;
    expect(r.answered).toEqual([B]);
    expect(r.attempts).toBe(1);
    expect(a.linkState(B).state).toBe('connected');
    // The replier learns that its answer arrived from the announcer's confirmation.
    expect(b.linkState(A).state).toBe('connected');
  });

  it('a device that only HEARS the other is "Discovered", never "Connected"', async () => {
    const { m, a, b } = pair(202);
    b.configure({ discoverable: false });
    const p = a.announce();
    await m.clock.run(20_000);
    const r = await p;
    expect(r.answered).toEqual([]);
    expect(r.attempts).toBe(2); // one bounded retry, then stop
    expect(b.linkState(A).state).toBe('discovered');
    expect(a.peers.has(B)).toBe(false);
  });

  it('simultaneous announcements collide (half duplex) and the random back-off resolves them', async () => {
    let resolved = 0;
    let collidedFirst = 0;
    for (let seed = 0; seed < 10; seed++) {
      const { m, a, b } = pair(300 + seed);
      const pa = a.announce();
      const pb = b.announce();
      await m.clock.run(30_000);
      await Promise.all([pa, pb]);
      if (m.delivered.some((d) => d.kind === AppKind.Hello && d.reason === 'receiver was transmitting')) collidedFirst++;
      if (a.linkState(B).state === 'connected' && b.linkState(A).state === 'connected') resolved++;
    }
    expect(collidedFirst).toBe(10); // the first announcements really overlapped
    expect(resolved).toBe(10);
  });

  it('asymmetric link: phone → laptop is dead; the phone reports a one-way link, not a connection', async () => {
    const { m, a, b } = pair(203);
    m.directedLoss.set(`${B}>${A}`, 1);
    const p = a.announce();
    await m.clock.run(20_000);
    expect((await p).answered).toEqual([]);
    expect(b.linkState(A).state).toBe('discovered');
    const c = b.checkConnection(A);
    await m.clock.run(m.clock.t + 20_000);
    const st = await c;
    expect(st.state).toBe('one-way');
    expect(st.label).toMatch(/return link unavailable/);
    expect(a.peers.has(B)).toBe(false); // the laptop never heard the phone: nothing invented
  });

  it('lossy return direction (50 %): the bounded check retries still verify the link in most trials', async () => {
    let connected = 0;
    for (let seed = 0; seed < 12; seed++) {
      const { m, a, b } = pair(400 + seed);
      m.directedLoss.set(`${B}>${A}`, 0.5);
      // The laptop heard the phone earlier (an announcement), then checks the return link.
      await a.receive(encodeApp({ kind: AppKind.Hello, secure: false, src: B, dst: 0, chan: 0, id: 1, payload: encodeHello({ op: HelloOp.Announce, caps: Cap.Messaging | Cap.LinkCheck, name: 'Phone', deviceId: null }) }));
      (b as unknown as { helloReplied: Map<number, number> }).helloReplied.clear();
      const c = a.checkConnection(B);
      await m.clock.run(m.clock.t + 20_000);
      if ((await c).state === 'connected') connected++;
    }
    // Each attempt needs check (A→B, clean) and reply (B→A, 50 %): 3 attempts ≈ 87.5 % per trial.
    expect(connected).toBeGreaterThanOrEqual(8);
  });

  it('duplicate announcements within 3 s get one reply; a later one gets another', async () => {
    const { m, a, b } = pair(204);
    const hello = (id: number) => encodeApp({ kind: AppKind.Hello, secure: false, src: A, dst: 0, chan: 0, id, payload: encodeHello({ op: HelloOp.Announce, caps: 0x7f, name: 'Laptop', deviceId: null }) });
    await b.receive(hello(10));
    await b.receive(hello(11));
    await m.clock.run(5000);
    expect(b.stats.hellosOut).toBe(1);
    await b.receive(hello(12));
    await m.clock.run(10_000);
    expect(b.stats.hellosOut).toBe(2);
    void a;
  });

  it('a V9.1 peer (no LinkCheck capability) gets one announcement as the check, and an honest explanation', async () => {
    const { m, b } = pair(205);
    await b.receive(encodeApp({ kind: AppKind.Hello, secure: false, src: C, dst: 0, chan: 0, id: 3, payload: encodeHello({ op: HelloOp.Announce, caps: 0x3f, name: 'Old phone', deviceId: null }) }));
    const before = b.stats.hellosOut;
    const c = b.checkConnection(C);
    await m.clock.run(m.clock.t + 10_000);
    const st = await c;
    // Reply to its announcement, the one check announcement, and a confirmation to the laptop in range that answered it.
    expect(b.stats.hellosOut - before).toBeLessThanOrEqual(3);
    expect(st.state).toBe('one-way');
    expect(st.detail).toMatch(/older version/);
  });

  it('an acknowledged direct message also proves the return direction', async () => {
    const { m, a, b } = pair(206);
    const s = a.sendText(B, 'hi');
    await m.clock.run(20_000);
    expect((await s).state).toBe('delivered');
    expect(a.linkState(B).state).toBe('connected');
    void b;
  });

  it('a device not heard for 10 minutes becomes "Unavailable"', async () => {
    const { m, a, b } = pair(207);
    const p = a.announce();
    await m.clock.run(15_000);
    await p;
    await m.clock.run(m.clock.t + 11 * 60_000);
    expect(a.linkState(B).state).toBe('unavailable');
    void b;
  });
});

describe('V9.2 mutual discovery through real waveforms (waveform simulation)', () => {
  it('laptop and phone discover each other and both verify the two-way link', async () => {
    const { m, a, b } = pair(208);
    m.phy = 'waveform';
    const p = a.announce();
    await m.clock.run(15_000);
    expect((await p).answered).toEqual([B]);
    expect(a.linkState(B).state).toBe('connected');
    expect(b.linkState(A).state).toBe('connected');
  }, 120_000);
});
