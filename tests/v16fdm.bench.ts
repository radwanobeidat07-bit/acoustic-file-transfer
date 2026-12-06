/**
 * V16 throughput experiment (SIMULATION, rendered waveforms, real decoder): does sending two
 * halves of a file at the same time on the disjoint physical channels A (17.5–19 kHz) and
 * B (19–20 kHz) beat one transfer on the main 18.5–20 kHz band, at the SAME total transmit
 * power? Each half is an ordinary V6 transfer; the receiver decodes both bands at once.
 *
 * Run: npx vitest run --config vitest.bench.config.ts tests/v16fdm.bench.ts
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { it } from 'vitest';
import { Q6Plan, renderQ6 } from '../src/modem/quiet6/plan';
import { getQ6Profile, Q6_BANDS, type Q6Profile } from '../src/modem/quiet6/params';
import { ReceiverEngine } from '../src/transfer/engine';
import { bytesEqual } from '../src/utils/bytes';
import { concatF32, randomBytes, silence } from './helpers';
import { applyChannel, measureSignalPower, type ChannelSpec } from './bench/v71harness';

const SR = 48000;
const PROT = { ratio: 0.25, min: 2, groupMax: 32 };

async function render(bytes: Uint8Array, profile: Q6Profile, tid: number, amp: number): Promise<Float32Array> {
  const plan = await Q6Plan.create({ name: `h${tid}.bin`, mime: 'application/octet-stream', bytes }, { profile, maxFileSize: 1 << 20, tid, protection: PROT, compression: 'off' });
  return concatF32([...renderQ6(plan, plan.bursts(), SR, amp)].map((k) => k.samples));
}

function mix(a: Float32Array, b: Float32Array): Float32Array {
  const out = new Float32Array(Math.max(a.length, b.length));
  out.set(a);
  for (let i = 0; i < b.length; i++) out[i] += b[i];
  return out;
}

async function decode(x: Float32Array, expect: Uint8Array[]): Promise<{ ok: boolean; doneSec: number | null }> {
  const got = new Map<number, number>();
  let pushed = 0;
  const e = new ReceiverEngine({ profiles: [], sampleRate: SR, maxFileSize: 1 << 20, quiet6: Q6_BANDS }, (ev) => {
    if (ev.kind === 'receiver' && ev.event.kind === 'verified') {
      const i = expect.findIndex((b) => bytesEqual(b, ev.event.kind === 'verified' ? ev.event.file : new Uint8Array()));
      if (i >= 0 && !got.has(i)) got.set(i, pushed / SR);
    }
  });
  for (let o = 0; o < x.length; o += 2048) { e.push(x.subarray(o, o + 2048)); pushed = Math.min(x.length, o + 2048); await e.idle(); }
  const ok = got.size === expect.length;
  return { ok, doneSec: ok ? Math.max(...got.values()) - 0.4 : null };
}

it('V16: two-channel FDM vs single main-band transfer at equal total power', async () => {
  await measureSignalPower();
  const speed = getQ6Profile('q6-speed')!;
  const variants: Array<{ id: string; profiles: Q6Profile[] }> = [
    { id: 'main · Speed DQPSK r2/3', profiles: [speed] },
    { id: 'main · Automatic DQPSK r1/2', profiles: [getQ6Profile('q6-auto')!] },
    { id: 'A+B · DQPSK r1/2', profiles: [getQ6Profile('q6-compat')!, getQ6Profile('q6-high')!] },
    { id: 'A+B · DQPSK r2/3', profiles: [{ ...getQ6Profile('q6-compat')!, mode: speed.mode, id: 80 }, { ...getQ6Profile('q6-high')!, mode: speed.mode, id: 81 }] },
  ];
  const channels: ChannelSpec[] = [{ id: 'steady20', label: '20 dB steady', snrDb: 20 }, { id: 'steady12', label: '12 dB steady', snrDb: 12 }, { id: 'fade14', label: '14 dB, 3 dB fading', snrDb: 14, fadeDb: 3, fadeTauSec: 0.8 }];
  const size = 4096;
  const rows: Array<Record<string, unknown>> = [];
  for (const ch of channels) {
    for (const v of variants) {
      for (let trial = 1; trial <= 3; trial++) {
        const file = randomBytes(size, 100 + trial);
        const parts = v.profiles.length === 1 ? [file] : (() => {
          // Split proportionally to each band's carrier count (A: 32, B: 21) so both finish together.
          const cut = Math.round(size * 32 / 53);
          return [file.subarray(0, cut), file.subarray(cut)];
        })();
        const amp = 0.35 / Math.sqrt(v.profiles.length); // equal total power
        const sigs = await Promise.all(parts.map((p, i) => render(p, v.profiles[i], 0x1600 + i, amp)));
        const air = Math.max(...sigs.map((s) => s.length)) / SR;
        const x = applyChannel(concatF32([silence(0.4, SR), sigs.reduce(mix), silence(0.6, SR)]), ch, trial * 31 + size);
        const r = await decode(x, parts.map((p) => p.slice()));
        rows.push({ channel: ch.id, variant: v.id, trial, airSec: +air.toFixed(2), ok: r.ok, doneSec: r.doneSec === null ? null : +r.doneSec.toFixed(2), goodputBps: r.doneSec ? Math.round(size * 8 / r.doneSec) : null });
      }
    }
  }
  mkdirSync('docs/bench-v9', { recursive: true });
  writeFileSync('docs/bench-v9/v16-fdm.json', JSON.stringify({ size, note: 'simulation; equal total transmit power; one-way with 25 % recovery packets', rows }, null, 2) + '\n');
  const lines = ['| Channel | Variant | Delivered | Median airtime (s) | Median verified (s) | Median goodput (bit/s) |', '|---|---|---:|---:|---:|---:|'];
  const med = (a: number[]) => a.length ? a.sort((x, y) => x - y)[Math.floor(a.length / 2)] : NaN;
  for (const ch of channels) for (const v of variants) {
    const rs = rows.filter((r) => r.channel === ch.id && r.variant === v.id);
    const ok = rs.filter((r) => r.ok);
    lines.push(`| ${ch.label} | ${v.id} | ${ok.length}/${rs.length} | ${med(rs.map((r) => r.airSec as number)).toFixed(2)} | ${ok.length ? med(ok.map((r) => r.doneSec as number)).toFixed(2) : '—'} | ${ok.length ? med(ok.map((r) => r.goodputBps as number)) : '—'} |`);
  }
  writeFileSync('docs/bench-v9/v16-fdm.md', `# V16 two-channel FDM experiment (simulation)\n\n4 KiB random file, one-way with 25 % recovery packets, equal total transmit power (each channel at −3 dB in the split variants). Rendered waveforms, real decoder, simulated channel only.\n\n${lines.join('\n')}\n`);
  console.log(lines.join('\n'));
}, 900_000);
