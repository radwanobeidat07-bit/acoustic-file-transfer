/** V7.1 test helper: a protected direct quiet transfer with acoustic repair feedback, between two simulated devices. */
import { decodeRepairMessage } from '../src/v71/repairMessages';
import { RepairRequester } from '../src/v71/repairRequester';
import { RepairSender } from '../src/v71/repairSender';
import { Q6Plan, renderQ6, type Q6Burst, type Q6Protection } from '../src/modem/quiet6/plan';
import { getQ6Profile, Q6_BANDS, type Q6Profile } from '../src/modem/quiet6/params';
import { ReceiverEngine } from '../src/transfer/engine';
import { mulberry32 } from '../src/utils/hash';
import { AcousticSim, type SimOptions } from './sim';

const SR = 48000;

export interface RepairPairOptions extends SimOptions {
  bytes: Uint8Array;
  profile?: Q6Profile;
  protection: Q6Protection;
  /** Damage a burst of a sender pass (pass 1 = first pass; polls count as passes of the same number). */
  damage?: (b: Q6Burst, pass: number, call: number) => boolean;
  listenMs?: number;
  maxRepairPasses?: number;
  feedback?: boolean;
  /** Override the profile's packet size. */
  packetSize?: number;
}

export async function repairPair(o: RepairPairOptions) {
  const plan = await Q6Plan.create({ name: 'r.bin', mime: 'application/octet-stream', bytes: o.bytes }, { profile: o.packetSize ? { ...(o.profile ?? getQ6Profile('q6-auto')!), packetSize: o.packetSize } : o.profile ?? getQ6Profile('q6-auto')!, maxFileSize: 1 << 21, tid: 0x7101, protection: o.protection });
  let sender: RepairSender | null = null;
  let requester: RepairRequester | null = null;
  const txEngine = new ReceiverEngine({ profiles: [], sampleRate: SR, maxFileSize: 1 << 21, acceptData: false, quiet6: [Q6_BANDS[0]] }, (e) => {
    if (e.kind === 'control' && e.origin.kind === 'q6' && e.frame.transferId === sender?.transferId) {
      const m = decodeRepairMessage(e.frame.payload);
      if (m) sender.handle(m);
    }
  });
  const rxEngine = new ReceiverEngine({ profiles: [], sampleRate: SR, maxFileSize: 1 << 21, quiet6: [Q6_BANDS[0]] }, (e) => {
    if (e.kind === 'trailer') requester?.trailer(e.transferId, e.listening, e.pass);
    else if (e.kind === 'q6activity') requester?.activity();
  });
  const sim = new AcousticSim(txEngine, rxEngine, { selfEcho: 0.3, ...o });
  if (o.feedback !== false) requester = new RepairRequester({ io: sim.io('b'), receiver: rxEngine.receiver, amplitude: 0.35 });
  const txIo = sim.io('a');
  let calls = 0;
  let pass = 0;
  const rnd = mulberry32(5);
  sender = new RepairSender({
    plan,
    listenMs: o.listenMs,
    maxRepairPasses: o.maxRepairPasses,
    io: {
      now: txIo.now,
      setTimer: txIo.setTimer,
      clearTimer: txIo.clearTimer,
      play: async (bursts) => {
        calls++;
        const trailer = bursts.find((b) => b.kind === 'trailer');
        pass = trailer ? trailer.seq : pass;
        const parts: Float32Array[] = [];
        for (const c of renderQ6(plan, bursts, SR, 0.35)) {
          let x = c.samples;
          if (c.burst && o.damage?.(c.burst, pass, calls)) {
            x = x.slice();
            for (let i = Math.floor(x.length * 0.3); i < Math.floor(x.length * 0.7); i++) x[i] = 0.6 * (rnd() - 0.5);
          }
          parts.push(x);
        }
        const n = parts.reduce((a, p) => a + p.length, 0);
        const out = new Float32Array(n);
        let off = 0;
        for (const p of parts) { out.set(p, off); off += p.length; }
        await txIo.transmit(out);
      },
    },
  });
  const tid = (0x51600000 | plan.info.tid) >>> 0;
  return {
    sim, plan, sender, requester, rxEngine, tid,
    verifiedFile: () => rxEngine.receiver.getFile(tid)?.file ?? null,
    finished: () => ['confirmed', 'unconfirmed', 'failed', 'cancelled'].includes(sender!.state),
  };
}
