/**
 * V9.3: half-duplex response windows, direction-specific transmit levels, and the message-loss
 * scenario from the user's report (laptop -> phone, 3 quick messages, 1 lost).
 * PROTOCOL SIMULATION (half duplex, 400 ms carrier-sense delay). Not a physical result.
 */
import { describe, expect, it } from 'vitest';
import { AcousticMedium } from './platformSim';
import { PlatformNode, TX_LEVELS } from '../src/platform/node';

const A = 0xa0000001, B = 0xb0000002;

function pair(seed: number) {
  const m = new AcousticMedium(seed);
  m.halfDuplex = true;
  m.senseDelayMs = 400;
  const a = m.add({ id: A, name: 'Laptop', pos: [0, 0], opts: { discoverable: true } });
  const b = m.add({ id: B, name: 'Phone', pos: [1.5, 0], opts: { discoverable: true } });
  return { m, a, b };
}
const received = (n: PlatformNode) => [...n.conversations.values()].flatMap((c) => c.messages.filter((x) => !x.outgoing).map((x) => x.text));

describe('V9.3 consecutive messages under half duplex (the "2 of 3" report)', () => {
  it('three quick messages laptop -> phone, then three phone -> laptop: all arrive once, all confirmed, 20 of 20 seeds', async () => {
    for (let seed = 0; seed < 20; seed++) {
      const { m, a, b } = pair(600 + seed);
      const ab = ['one', 'two', 'three'].map((t) => a.sendText(B, t));
      await m.clock.run(45_000);
      const ba = ['eins', 'zwei', 'drei'].map((t) => b.sendText(A, t));
      await m.clock.run(90_000);
      expect((await Promise.all([...ab, ...ba])).map((x) => x.state)).toEqual(Array(6).fill('delivered'));
      expect(received(b)).toEqual(['one', 'two', 'three']);
      expect(received(a)).toEqual(['eins', 'zwei', 'drei']);
    }
  }, 120_000);

  it('both devices send at the same instant (first attempts collide): random back-off recovers', async () => {
    let both = 0, arrived = 0;
    for (let seed = 0; seed < 20; seed++) {
      const { m, a, b } = pair(700 + seed);
      const s = [a.sendText(B, 'from laptop'), b.sendText(A, 'from phone')];
      await m.clock.run(60_000);
      const st = (await Promise.all(s)).map((x) => x.state);
      if (st.every((x) => x === 'delivered')) both++;
      if (received(a).length === 1 && received(b).length === 1) arrived++;
      expect(st.every((x) => x === 'delivered' || x === 'unconfirmed')).toBe(true); // never a false state
    }
    // Half duplex with a 400 ms sensing delay: a collision can repeat by chance (seed 702 collides on all
    // 4 attempts). Measured with these seeds: 19/20 pairs arrive, 18/20 both confirmed.
    expect(arrived).toBeGreaterThanOrEqual(19);
    expect(both).toBeGreaterThanOrEqual(17);
  }, 120_000);

  it('twenty consecutive messages including Arabic: exact content, no duplicates, all confirmed', async () => {
    const { m, a, b } = pair(650);
    const texts = Array.from({ length: 20 }, (_, i) => (i % 3 === 0 ? `مرحبا ${i} — رسالة` : `message ${i} ✓`));
    const sends = texts.map((t) => a.sendText(B, t));
    await m.clock.run(240_000);
    expect((await Promise.all(sends)).every((s) => s.state === 'delivered')).toBe(true);
    expect(received(b)).toEqual(texts);
  }, 120_000);

  it('dead return link: messages still arrive, the sender says "unconfirmed", never "delivered"', async () => {
    const { m, a, b } = pair(651);
    m.directedLoss.set(`${B}>${A}`, 1);
    const sends = ['one', 'two', 'three'].map((t) => a.sendText(B, t));
    await m.clock.run(90_000);
    expect((await Promise.all(sends)).map((s) => s.state)).toEqual(['unconfirmed', 'unconfirmed', 'unconfirmed']);
    expect(received(b).sort()).toEqual(['one', 'three', 'two']);
    expect(b.linkState(A).state).not.toBe('connected');
  }, 60_000);
});

describe('V9.3 direction-specific transmit levels', () => {
  // The phone's speaker gets nothing through on the main band, only on 17.5–19 kHz (channel 1).
  const weakPhoneSpeaker = (m: AcousticMedium) => { m.configLoss.set(`${B}>${A}@0`, 1); m.configLoss.set(`${B}>${A}@0.r`, 1); m.configLoss.set(`${B}>${A}@1.r`, 0); };

  it('laptop announces; the phone answers, gets no confirmation, answers again at the robust level: both Connected', async () => {
    const { m, a, b } = pair(660);
    weakPhoneSpeaker(m);
    const p = a.announce();
    await m.clock.run(30_000);
    await p;
    expect(a.linkState(B).state).toBe('connected');
    expect(b.linkState(A).state).toBe('connected');
    expect(b.txFor(A).channel).toBe(TX_LEVELS[TX_LEVELS.length - 1].channel);
    expect(a.txFor(B).level).toBe(0); // the laptop -> phone direction keeps the fast level
  }, 60_000);

  it('phone messages to the laptop: retries move to the robust level, and later messages start there', async () => {
    const { m, a, b } = pair(661);
    weakPhoneSpeaker(m);
    const first = b.sendText(A, 'first');
    await m.clock.run(60_000);
    expect((await first).state).toBe('delivered');
    const second = b.sendText(A, 'second');
    await m.clock.run(m.clock.t + 30_000);
    expect((await second).state).toBe('delivered');
    expect(received(a)).toEqual(['first', 'second']);
    expect(b.txFor(A).level).toBe(TX_LEVELS.length - 1);
    // The second message needed no retry: it was sent straight at the level that works.
    expect(b.log.filter((l) => l.what.includes('retry')).length).toBeLessThanOrEqual(2);
  }, 60_000);

  it('levels are bounded: a completely dead direction never escalates past the last level or loops', async () => {
    const { m, a, b } = pair(662);
    m.directedLoss.set(`${B}>${A}`, 1);
    const p = a.announce();
    await m.clock.run(60_000);
    expect((await p).answered).toEqual([]);
    expect(b.txFor(A).level).toBeLessThanOrEqual(TX_LEVELS.length - 1);
    const repliesFromPhone = m.delivered.filter((d) => d.from === B && d.to === A).length;
    expect(repliesFromPhone).toBeLessThanOrEqual(4); // two announcements x (answer + one repeat)
  }, 60_000);
});

describe('V9.3 escalation through real waveforms (waveform simulation)', () => {
  it('phone answers on the main band are lost; its repeat on 17.5–19 kHz robust is rendered, decoded, and both end Connected', async () => {
    const { m, a, b } = pair(670);
    m.phy = 'waveform';
    m.configLoss.set(`${B}>${A}@0`, 1);
    m.configLoss.set(`${B}>${A}@0.r`, 1);
    const p = a.announce();
    await m.clock.run(30_000);
    expect((await p).answered).toEqual([B]);
    expect(a.linkState(B).state).toBe('connected');
    expect(b.linkState(A).state).toBe('connected');
    expect(b.txFor(A).channel).toBe(1);
  }, 180_000);
});
