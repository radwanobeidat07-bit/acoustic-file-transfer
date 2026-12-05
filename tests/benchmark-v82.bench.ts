import { writeFileSync } from 'node:fs';
import { it, expect } from 'vitest';
import { chooseV71 } from '../src/v71/strategy';
import { bytesEqual } from '../src/utils/bytes';
import { addEchoes, concatF32, randomBytes, resample, silence } from './helpers';
import { Q6_CONTROL_BAND, renderQ6Control } from '../src/modem/quiet6/control';
import { encodeRepairMessage } from '../src/v71/repairMessages';
import { authenticateRepair, verifyRepair } from '../src/security/controlAuth';
import { ReceiverEngine } from '../src/transfer/engine';
import { applyChannel, CONFIGS, measureSignalPower, oneWay, type ChannelSpec } from './bench/v71harness';
import { repairPair } from './v71repair';

const fade: ChannelSpec = { id: 'fade10', label: '10 dB, 3 dB fading and impulses', snrDb: 10, fadeDb: 3, fadeTauSec: 0.8, impulsesPerSec: 0.3 };
const clean: ChannelSpec = { id: 'steady20', label: '20 dB steady', snrDb: 20 };
const sourceLike = randomBytes(480, 8);
const compressible = Uint8Array.from({ length: 1444 }, (_, i) => sourceLike[i % sourceLike.length]);

it('screens packet sizes, code rates and V8.2 against historical coordination with real waveforms', async () => {
  await measureSignalPower();
  const runs = [];
  for (const [label, bytes, channel, reverseLost, trials] of [
    ['tiny', randomBytes(50, 42), clean, false, 1],
    ['tiny', randomBytes(100, 42), clean, false, 1],
    ['random', randomBytes(512, 42), clean, false, 1],
    ['compressible', compressible, clean, false, 2],
    ['compressible', compressible, fade, true, 3],
    ['random', randomBytes(1024, 42), fade, false, 4],
    ['random', randomBytes(2048, 42), fade, false, 1],
    ['random', randomBytes(5120, 42), clean, false, 2],
    ['random', randomBytes(10240, 42), clean, false, 1],
    ['random', randomBytes(51200, 42), clean, false, 1],
  ] as const) {
    for (const version of ['v6', 'v8', 'v81', 'v82'] as const) {
      for (const preference of ['speed', 'auto', 'reliability'] as const) {
        if (version === 'v6' && preference !== 'auto') continue;
        if (bytes.length > 10240 && (version === 'v6' || preference !== 'speed')) continue;
        for (let trial = 1; trial <= trials; trial++) {
          const d = chooseV71({ preference, generation: version === 'v6' ? 'v8' : version, size: bytes.length, protection: true, senderFeedback: true });
          const compression = label === 'compressible' ? 'auto' : 'off';
          if (version === 'v6' || bytes.length <= 240) {
            const c = version === 'v6' ? CONFIGS['v6-auto'] : { id: version, label: version, profile: d.profile, protection: d.protection, repeatSingle: d.repeatSingle };
            const r = await oneWay(bytes, { ...c, compression }, channel, trial);
            runs.push({ label, bytes: bytes.length, channel: channel.id, trial, version, preference, first: r.completed, delivered: r.completed, confirmed: false, verifiedSec: r.verifiedSec, sessionSec: r.airSec, airSec: r.airSec, initialSec: r.airSec });
            continue;
          }
          const p = await repairPair({
            bytes, compression, packetSizeForPayload: d.packetSizeForPayload, profile: d.profile, protection: d.protection!, v81: version !== 'v8', v82: version === 'v82',
            forward: (x, t) => applyChannel(x, channel, trial * 1009 + Math.round(t * 10)),
            reverse: (x, t) => applyChannel(x, { ...clean, snrDb: 8 }, trial * 1429 + Math.round(t * 10)),
            damageReply: () => reverseLost ? 'all' : false,
          });
          p.sender.start();
          await p.sim.run(p.finished, bytes.length > 10240 ? 600 : 250);
          const sn = p.sender.snapshot();
          const file = p.verifiedFile();
          if (file) expect(bytesEqual(file, bytes)).toBe(true);
          if (sn.state === 'confirmed') expect(file).not.toBeNull();
          const verifiedSec = p.verifiedAt() === null ? null : p.verifiedAt()! / 1000;
          runs.push({ label, bytes: bytes.length, payloadBytes: p.plan.info.payloadSize, channel: channel.id, reverseLost, trial, version, preference,
            first: verifiedSec !== null && verifiedSec <= (p.firstAudioEnd() ?? 0) / 1000 + 0.3,
            delivered: !!file, confirmed: sn.state === 'confirmed', verifiedSec, sessionSec: p.sim.t / 48000,
            airSec: sn.timing.airMs / 1000, initialSec: (sn.timing.firstPassMs ?? 0) / 1000, repairSec: sn.timing.repairAirMs / 1000,
            afterVerifySec: p.airAfterVerify() === null ? null : p.airAfterVerify()! / 1000,
            crcFailed: p.rxEngine.snapshot().quiet6?.stageCounts.crcFailed ?? null });
        }
      }
    }
  }
  writeFileSync('docs/benchmark-v82-results.json', JSON.stringify({ runs }, null, 2) + '\n');

  const screening = [];
  for (const size of [1024, 5120]) {
    const bytes = randomBytes(size, 419);
    for (const packetSize of [128, 160, 192, 240, 256, 384, 512]) {
      for (const key of ['q6-speed', 'q6-auto'] as const) {
        const d = chooseV71({ preference: 'speed', size, manualProfile: key, protection: true, senderFeedback: true });
        for (let trial = 1; trial <= 4; trial++) {
          screening.push(await oneWay(bytes, { id: `${key}/${packetSize}`, label: key, profile: d.profile, protection: d.protection, packetSize }, fade, trial));
        }
      }
    }
  }
  writeFileSync('docs/benchmark-v82-results.json', JSON.stringify({ runs, screening }, null, 2) + '\n');
}, 900_000);

it('compares compact-payload Speed candidates with live repair', async () => {
  await measureSignalPower();
  const candidates = [];
  for (const [label, bytes] of [['compact', compressible], ['random', randomBytes(1024, 42)]] as const) {
    for (const [packetSize, minimum, mode] of [[192, 1, 'q6-speed'], [240, 1, 'q6-speed'], [256, 1, 'q6-speed'], [240, 2, 'q6-speed'], [240, 1, 'q6-auto']] as const) {
      const d = chooseV71({ preference: 'speed', size: bytes.length, manualProfile: mode, protection: true, senderFeedback: true });
      for (let trial = 1; trial <= 8; trial++) {
        const p = await repairPair({
          bytes, compression: label === 'compact' ? 'auto' : 'off', packetSize, profile: d.profile,
          protection: { ...d.protection!, min: minimum }, v82: true, checkpointRatio: Infinity,
          forward: (x, t) => applyChannel(x, fade, trial * 1009 + Math.round(t * 10)),
          reverse: (x, t) => applyChannel(x, { ...clean, snrDb: 8 }, trial * 1429 + Math.round(t * 10)),
        });
        p.sender.start();
        await p.sim.run(p.finished, 120);
        const file = p.verifiedFile();
        const sn = p.sender.snapshot();
        if (file) expect(bytesEqual(file, bytes)).toBe(true);
        candidates.push({ label, packetSize, minimum, mode, trial, delivered: !!file, confirmed: sn.state === 'confirmed',
          first: p.verifiedAt() !== null && p.verifiedAt()! <= (p.firstAudioEnd() ?? 0) + 300,
          verifiedSec: p.verifiedAt() === null ? null : p.verifiedAt()! / 1000, sessionSec: p.sim.t / 48000, airSec: sn.timing.airMs / 1000,
        });
      }
    }
  }
  writeFileSync('docs/benchmark-v82-candidates.json', JSON.stringify(candidates, null, 2) + '\n');
}, 600_000);

it('screens quiet DONE independently on asymmetric simulated reverse channels', async () => {
  await measureSignalPower();
  const tid = 0x51608202;
  const nonce = 0x82020001;
  const key = randomBytes(32, 7);
  const digest = randomBytes(32, 9);
  const rows = [];
  for (const variant of ['legacy', 'scoped', 'secure'] as const) {
    const body = encodeRepairMessage({ type: 'done', pass: 1, nonce: variant === 'legacy' ? undefined : nonce });
    const payload = variant === 'secure' ? authenticateRepair(body, key, tid, digest) : body;
    const signal = concatF32([silence(0.3, 48000), renderQ6Control(tid, 2, payload, 0.35), renderQ6Control(tid, 3, payload, 0.35), silence(0.3, 48000)]);
    for (const [label, snrDb, echo] of [['weak', 1, false], ['moderate', 3, false], ['drift-echo', 8, true]] as const) {
      for (let trial = 1; trial <= 10; trial++) {
        const channelInput = echo ? resample(addEchoes(signal, 48000, [[0.0012, 0.35], [0.0045, 0.2]]), 0.9997) : signal;
        const waveform = applyChannel(channelInput, { id: label, label, snrDb }, trial * 113);
        let decoded = false;
        const engine = new ReceiverEngine({ profiles: [], quiet6: [Q6_CONTROL_BAND], acceptData: false, sampleRate: 48000, maxFileSize: 1 << 20 }, (e) => {
          if (e.kind !== 'control' || e.frame.transferId !== tid) return;
          const answer = verifyRepair(e.frame.payload, key, tid, digest);
          if (answer?.message.type === 'done' && answer.message.nonce === (variant === 'legacy' ? undefined : nonce) &&
              answer.authenticated === (variant === 'secure')) decoded = true;
        });
        for (let off = 0; off < waveform.length; off += 2048) engine.push(waveform.subarray(off, off + 2048));
        await engine.idle();
        rows.push({ variant, label, snrDb, trial, decoded });
      }
    }
  }
  writeFileSync('docs/benchmark-v82-reverse.json', JSON.stringify(rows, null, 2) + '\n');
}, 180_000);
