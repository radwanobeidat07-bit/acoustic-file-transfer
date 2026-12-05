/** V7.1 test helper: a protected direct quiet transfer with acoustic repair feedback, between two simulated devices. */
import { decodeRepairMessage } from '../src/v71/repairMessages';
import { RepairRequester } from '../src/v71/repairRequester';
import { RepairSender } from '../src/v71/repairSender';
import { Q6Plan, renderQ6, type Q6Burst, type Q6Protection } from '../src/modem/quiet6/plan';
import { getQ6Profile, Q6_BANDS, type Q6Profile } from '../src/modem/quiet6/params';
import { ReceiverEngine } from '../src/transfer/engine';
import { toHex } from '../src/utils/bytes';
import { mulberry32 } from '../src/utils/hash';
import { AcousticSim, type SimOptions } from './sim';

const SR = 48000;

export interface RepairPairOptions extends SimOptions {
  bytes: Uint8Array;
  compression?: 'auto' | 'off';
  verifySecure?: (file: Uint8Array) => Promise<boolean>;
  profile?: Q6Profile;
  protection: Q6Protection;
  /** Damage a burst of a sender pass (pass 1 = first pass; polls count as passes of the same number). */
  damage?: (b: Q6Burst, pass: number, call: number) => boolean;
  listenMs?: number;
  maxRepairPasses?: number;
  feedback?: boolean;
  /** Override the profile's packet size. */
  packetSize?: number;
  packetSizeForPayload?: (bytes: number) => number;
  /** V7.2 sender behaviour (default true); false = V7.1 (and the receiver sends NEED once). */
  adaptive?: boolean;
  blind?: boolean;
  maxPolls?: number;
  /** Receiver NEED copies (default 2 when adaptive, else 1). */
  needCopies?: number;
  /** Damage the receiver's replies (call = reply number, from 1): silence all of it, or only the first copy. */
  damageReply?: (call: number) => 'all' | 'first' | false;
  /** Delay the receiver's replies by this many ms (on top of the turnaround). */
  replyDelayMs?: number;
  /** V8: file name / MIME in META (an encrypted envelope uses "aft8:<id>" / SEALED_MIME). */
  name?: string;
  mime?: string;
  /** V8: receiver control keys (encrypted transfers from paired devices). */
  controlKeys?: Record<string, Uint8Array>;
  /** V8.1 sender behaviour (default true); false = V7.2/V8. */
  v81?: boolean;
  v82?: boolean;
  checkpointRatio?: number;
  /** V8.1: the sender's decoder combines failed reply copies (default true). */
  combine?: boolean;
  /** V8.1: the sender can stop its playback on DONE (default true). */
  abort?: boolean;
  /** V8: sender-side check of a control payload (default: plain V7.1 decoding). */
  verifyControl?: (payload: Uint8Array, transferId: number) => ReturnType<typeof decodeRepairMessage>;
}

export async function repairPair(o: RepairPairOptions) {
  const plan = await Q6Plan.create({ name: o.name ?? 'r.bin', mime: o.mime ?? 'application/octet-stream', bytes: o.bytes }, { profile: o.packetSize ? { ...(o.profile ?? getQ6Profile('q6-auto')!), packetSize: o.packetSize } : o.profile ?? getQ6Profile('q6-auto')!, maxFileSize: 1 << 21, tid: 0x7101, protection: o.protection, compression: o.compression, packetSizeForPayload: o.packetSizeForPayload });
  let sender: RepairSender | null = null;
  let requester: RepairRequester | null = null;
  const txEngine = new ReceiverEngine({ profiles: [], sampleRate: SR, maxFileSize: 1 << 21, acceptData: false, quiet6: [Q6_BANDS[0]], combineCopies: o.combine ?? true }, (e) => {
    if (e.kind === 'control' && e.origin.kind === 'q6' && e.frame.transferId === sender?.transferId) {
      const m = o.verifyControl ? o.verifyControl(e.frame.payload, e.frame.transferId) : decodeRepairMessage(e.frame.payload);
      if (m) sender.handle(m, o.adaptive === false ? undefined : e.frame.seq);
    } else if (e.kind === 'q6undecoded') sender?.noteUndecoded(e.stage);
    else if (e.kind === 'sync' && e.link === 'q6') sender?.noteActivity();
  });
  let verifiedAt: number | null = null;
  let senderT0 = 0;
  const rxEngine = new ReceiverEngine({ profiles: [], sampleRate: SR, maxFileSize: 1 << 21, quiet6: [Q6_BANDS[0]] }, (e) => {
    if (e.kind === 'receiver' && e.event.kind === 'verified' && verifiedAt === null) {
      const { file, transferId, meta } = e.event;
      if (!o.verifySecure) verifiedAt = sim.io('b').now();
      else void o.verifySecure(file).then((ok) => {
        if (!ok) return;
        requester?.markSecureVerified(transferId, toHex(meta.sha256));
        verifiedAt = sim.io('b').now();
      });
    }
    if (e.kind === 'trailer') requester?.trailer(e.transferId, e.listening, e.pass, o.v82 ? e.listenMs : undefined, e.scope);
    else if (e.kind === 'q6activity') requester?.activity();
  });
  const sim = new AcousticSim(txEngine, rxEngine, { selfEcho: 0.3, ...o });
  const rxIo = sim.io('b');
  let replies = 0;
  const replyLog: Array<{ call: number; damaged: 'all' | 'first' | false; samples: number }> = [];
  const rr = mulberry32(9);
  const replyIo = {
    ...rxIo,
    transmit: async (x: Float32Array) => {
      replies++;
      const d = o.damageReply?.(replies);
      if (d) {
        x = x.slice();
        const end = d === 'all' ? x.length : Math.floor(x.length / 2);
        for (let i = 0; i < end; i++) x[i] = 0;
      }
      replyLog.push({ call: replies, damaged: d || false, samples: x.length });
      const start = rxIo.now();
      await rxIo.transmit(x);
      return { start, end: rxIo.now() };
    },
  };
  if (o.feedback !== false) requester = new RepairRequester({ io: replyIo, receiver: rxEngine.receiver, amplitude: 0.35, requireSecureVerification: o.v82, needCopies: o.needCopies ?? (o.adaptive === false ? 1 : 2), turnaroundMs: 250 + (o.replyDelayMs ?? 0), controlKeys: o.controlKeys ? () => o.controlKeys! : undefined });
  void rr;
  const txIo = sim.io('a');
  let calls = 0;
  let firstAudioEnd: number | null = null;
  let pass = 0;
  const rnd = mulberry32(5);
  sender = new RepairSender({
    plan,
    listenMs: o.listenMs,
    maxRepairPasses: o.maxRepairPasses,
    maxPolls: o.maxPolls,
    adaptive: o.adaptive,
    blind: o.blind,
    v81: o.v81,
    v82: o.v82,
    nonce: 0x82017101,
    authenticated: !!o.controlKeys,
    checkpointRatio: o.checkpointRatio,
    io: {
      abort: o.abort === false ? undefined : () => sim.abort('a'),
      now: txIo.now,
      setTimer: txIo.setTimer,
      clearTimer: txIo.clearTimer,
      play: async (bursts) => {
        if (calls === 0) senderT0 = txIo.now();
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
        const start = txIo.now();
        await txIo.transmit(out);
        if (calls === 1) firstAudioEnd = txIo.now();
        if (!o.v82) return;
        const airMs = txIo.now() - start;
        const controlMs = bursts.every((b) => b.kind === 'trailer') ? airMs : parts.at(-1)!.length / 48;
        return { startedAt: start, airMs, controlMs };
      },
    },
  });
  const tid = (0x51600000 | plan.info.tid) >>> 0;
  return {
    /** Receiver clock (ms, = sender clock in the simulator) when the SHA-256 verified, or null. */
    verifiedAt: () => verifiedAt,
    /** Sender air time (ms) after the receiver verified. */
    airAfterVerify: () => {
      if (verifiedAt === null) return null;
      const v = verifiedAt - senderT0;
      return sender!.snapshot().airLog.reduce((acc, x) => acc + Math.max(0, x.end - Math.max(v, x.start)), 0);
    },
    firstAudioEnd: () => firstAudioEnd,
    sim, plan, sender, requester, rxEngine, txEngine, tid, replyLog,
    verifiedFile: () => rxEngine.receiver.getFile(tid)?.file ?? null,
    finished: () => ['confirmed', 'unconfirmed', 'failed', 'cancelled'].includes(sender!.state),
  };
}
