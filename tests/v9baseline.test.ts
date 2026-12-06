/**
 * V9 regression guard for the protected direct path: the V8.2 small-file results (50 B Speed:
 * 1.73 s waveform, verified at 1.82 s in the 20 dB steady simulation; docs/V8.2.md) must not
 * get slower after the V9 platform additions. Same harness and seeds as the V8.2 benchmark.
 */
import { expect, it } from 'vitest';
import { chooseV71 } from '../src/v71/strategy';
import { randomBytes } from './helpers';
import { oneWay, type ChannelSpec } from './bench/v71harness';

const clean: ChannelSpec = { id: 'steady20', label: '20 dB steady', snrDb: 20 };

it('V8.2 small-file timings are unchanged (simulation)', async () => {
  const rows: string[] = [];
  for (const [size, pref, maxAir, maxVerified] of [[50, 'speed', 1.75, 1.85], [50, 'auto', 3.5, 1.85], [100, 'speed', 2.6, 2.6]] as const) {
    const bytes = randomBytes(size, 42);
    const d = chooseV71({ preference: pref, generation: 'v82', size, protection: true, senderFeedback: true });
    const r = await oneWay(bytes, { id: 'v82', label: 'v82', profile: d.profile, protection: d.protection, repeatSingle: d.repeatSingle, compression: 'off' }, clean, 1);
    rows.push(`${size} B ${pref}: air ${r.airSec.toFixed(2)} s, verified ${r.verifiedSec?.toFixed(2)} s`);
    expect(r.completed).toBe(true);
    expect(r.airSec).toBeLessThanOrEqual(maxAir);
    expect(r.verifiedSec!).toBeLessThanOrEqual(maxVerified);
  }
  console.log(rows.join('\n'));
});
