/**
 * V8 security layer: standard test vectors (RFC 9382 SPAKE2, RFC 9180 HPKE) and protocol /
 * failure-handling tests. Tests marked "acoustic" run the real V6 modem: rendered waveforms
 * through a simulated two-device channel, decoded by the real receiver (still a simulation,
 * not a physical test).
 */
import { describe, expect, it } from 'vitest';
import { p256 } from '@noble/curves/nist.js';
import { suite, sealFile, openFile, OpenError, ReplayGuard, SEALED_MIME, sealedMetaName, isSealed, HEADER_BYTES } from '../src/security/envelope';
import { fromHex, hex } from '../src/security/bytes';
import { spake2Finish, spake2Start, spake2Verify } from '../src/security/spake2';
import { MemoryStore, SecurityStore, type DeviceIdentity, type TrustedDevice } from '../src/security/identity';
import { newPairingCode, PairingSession, validCode, type PairingIO } from '../src/security/pairing';
import { acceptForSealed, authenticateRepair, verifyRepair } from '../src/security/controlAuth';
import { encodeRepairMessage } from '../src/v71/repairMessages';
import { renderQ6Control, Q6_CONTROL_BAND } from '../src/modem/quiet6/control';
import { ReceiverEngine } from '../src/transfer/engine';
import { AcousticSim } from './sim';
import { repairPair } from './v71repair';
import { getQ6Profile } from '../src/modem/quiet6/params';
import { mulberry32 } from '../src/utils/hash';

const enc = (s: string) => new TextEncoder().encode(s);

function randomData(n: number, seed: number): Uint8Array {
  const r = mulberry32(seed);
  return Uint8Array.from({ length: n }, () => Math.floor(r() * 256));
}

describe('SPAKE2 (RFC 9382) test vector', () => {
  it('P256-SHA256-HKDF-HMAC, Appendix B first vector (A=server, B=client)', () => {
    const w = BigInt('0x2ee57912099d31560b3a44b1184b9b4866e904c49d12ac5042c97dca461b1a5f');
    const x = BigInt('0x43dd0fd7215bdcb482879fca3220c6a968e66d70b1356cac18bb26c84a78d729');
    const y = BigInt('0xdcb60106f276b02606d8ef0a328c02e4b629f84f89786af5befb0bc75b6e66be');
    const a = spake2Start('A', w, enc('server'), enc('client'), x);
    const b = spake2Start('B', w, enc('server'), enc('client'), y);
    expect(hex(a.message).startsWith('04a56fa8')).toBe(true);
    expect(hex(b.message).startsWith('0406557e')).toBe(true);
    const ka = spake2Finish(a, b.message);
    const kb = spake2Finish(b, a.message);
    expect(ka.TT.length).toBe(287);
    expect(hex(ka.TT).startsWith('06000000')).toBe(true);
    expect(hex(ka.hashTT)).toBe('0e0672dc86f8e45565d338b0540abe6915bdf72e2b35b5c9e5663168e960a91b');
    expect(hex(ka.Ke)).toBe('0e0672dc86f8e45565d338b0540abe69');
    expect(hex(ka.Ka)).toBe('15bdf72e2b35b5c9e5663168e960a91b');
    expect(hex(ka.KcA)).toBe('00c12546835755c86d8c0db7851ae86f');
    expect(hex(ka.KcB)).toBe('a9fa3406c3b781b93d804485430ca27a');
    expect(hex(ka.myConfirm)).toBe('58ad4aa88e0b60d5061eb6b5dd93e80d9c4f00d127c65b3b35b1b5281fee38f0');
    expect(hex(kb.myConfirm)).toBe('d3e2e547f1ae04f2dbdbf0fc4b79f8ecff2dff314b5d32fe9fcef2fb26dc459b');
    expect(hex(kb.hashTT)).toBe(hex(ka.hashTT));
    expect(spake2Verify(ka, kb.myConfirm)).toBe(true);
    expect(spake2Verify(kb, ka.myConfirm)).toBe(true);
  });

  it('different passwords give different keys and failing confirmations; invalid elements are rejected', () => {
    const a = spake2Start('A', 1234n, enc('a'), enc('b'));
    const b = spake2Start('B', 1235n, enc('a'), enc('b'));
    const ka = spake2Finish(a, b.message);
    const kb = spake2Finish(b, a.message);
    expect(hex(ka.Ke)).not.toBe(hex(kb.Ke));
    expect(spake2Verify(ka, kb.myConfirm)).toBe(false);
    const bad = a.message.slice();
    bad[40] ^= 1;
    expect(() => spake2Finish(b, bad)).toThrow();
  });
});

describe('HPKE (RFC 9180) test vector through @hpke/core', () => {
  it('A.3.3 DHKEM(P-256, HKDF-SHA256), HKDF-SHA256, AES-128-GCM, Auth mode: seal, open and export', async () => {
    const skR = fromHex('d929ab4be2e59f6954d6bedd93e638f02d4046cef21115b00cdda2acb2a4440e');
    const skS = fromHex('1120ac99fb1fccc1e8230502d245719d1b217fe20505c7648795139d177f0de9');
    const R = await suite.kem.deriveKeyPair(fromHex('7bc93bde8890d1fb55220e7f3b0c107ae7e6eda35ca4040bb6651284bf0747ee'));
    const S = await suite.kem.deriveKeyPair(fromHex('874baa0dcf93595a24a45a7f042e0d22d368747daaa7e19f80a802af19204ba8'));
    // The derived keys are the RFC's skRm / skSm (public keys follow from them).
    expect(hex(new Uint8Array(await suite.kem.serializePublicKey(R.publicKey)))).toBe(hex(p256.getPublicKey(skR, false)));
    expect(hex(new Uint8Array(await suite.kem.serializePublicKey(S.publicKey)))).toBe(hex(p256.getPublicKey(skS, false)));
    const info = fromHex('4f6465206f6e2061204772656369616e2055726e');
    const sender = await suite.createSenderContext({ recipientPublicKey: R.publicKey, senderKey: S, info, ekm: fromHex('798d82a8d9ea19dbc7f2c6dfa54e8a6706f7cdc119db0813dacf8440ab37c857') });
    const skE = fromHex('6b8de0873aed0c1b2d09b8c7ed54cbf24fdf1dfc7a47fa501f918810642d7b91');
    expect(hex(new Uint8Array(sender.enc))).toBe(hex(p256.getPublicKey(skE, false)));
    const pt = fromHex('4265617574792069732074727574682c20747275746820626561757479');
    const aad = fromHex('436f756e742d30');
    const ct = new Uint8Array(await sender.seal(pt, aad));
    expect(hex(ct)).toBe('82ffc8c44760db691a07c5627e5fc2c08e7a86979ee79b494a17cc3405446ac2bdb8f265db4a099ed3289ffe19');
    const recipient = await suite.createRecipientContext({ recipientKey: R, enc: sender.enc, senderPublicKey: S.publicKey, info });
    expect(hex(new Uint8Array(await recipient.open(ct, aad)))).toBe(hex(pt));
    expect(hex(new Uint8Array(await recipient.export(new Uint8Array(0), 32)))).toBe('837e49c3ff629250c8d80d3c3fb957725ed481e59e2feb57afd9fe9a8c7c4497');
  });
});

/** Two paired devices (pairing simulated by sharing keys directly). */
async function pairedDevices() {
  const sa = new SecurityStore(new MemoryStore());
  const sb = new SecurityStore(new MemoryStore());
  const a = await sa.identity();
  const b = await sb.identity();
  const controlKey = randomData(32, 77);
  const tb: TrustedDevice = { id: b.id, name: 'B', publicKey: b.publicKey, controlKey, fingerprint: b.fingerprint, pairedAt: 0 };
  const ta: TrustedDevice = { id: a.id, name: 'A', publicKey: a.publicKey, controlKey, fingerprint: a.fingerprint, pairedAt: 0 };
  await sa.trust(tb);
  await sb.trust(ta);
  return { sa, sb, a, b, ta, tb, controlKey };
}

async function expectOpenFailure(p: Promise<unknown>, reason: string) {
  await expect(p).rejects.toBeInstanceOf(OpenError);
  await p.catch((e: OpenError) => expect(e.reason).toBe(reason));
}

describe('V8 encrypted envelope (HPKE Auth mode)', () => {
  it('round trip: compresses before encrypting, restores name, type and exact bytes, verifies SHA-256', async () => {
    const { a, b, ta, tb } = await pairedDevices();
    const text = enc('hello acoustic world '.repeat(40));
    const sealed = await sealFile(a, tb, { bytes: text, name: 'note.txt', mime: 'text/plain' });
    expect(sealed.compressed).toBe(true);
    expect(isSealed(sealed.envelope)).toBe(true);
    // The filename never appears in clear.
    expect(new TextDecoder('latin1').decode(sealed.envelope)).not.toContain('note.txt');
    const opened = await openFile(b, [ta], sealed.envelope, new ReplayGuard(new MemoryStore()), { maxSize: 1 << 20 });
    expect(opened.name).toBe('note.txt');
    expect(opened.mime).toBe('text/plain');
    expect(hex(opened.bytes)).toBe(hex(text));
    expect(opened.sender.id).toBe(a.id);
  });

  it('measures the security overhead of incompressible data', async () => {
    const { a, b, ta, tb } = await pairedDevices();
    const data = randomData(1444, 3);
    const sealed = await sealFile(a, tb, { bytes: data, name: 'file.bin', mime: 'application/octet-stream' });
    expect(sealed.compressed).toBe(false);
    // header 56 (enc as a compressed point) + tag 16 + inner (1 + 8 + 1 + 8 + 1 + 0 + 32): the default type costs no bytes.
    expect(HEADER_BYTES).toBe(56);
    expect(sealed.envelope.length - data.length).toBe(HEADER_BYTES + 16 + 1 + 8 + 1 + 8 + 1 + 0 + 32);
    const o = await openFile(b, [ta], sealed.envelope, new ReplayGuard(new MemoryStore()), { maxSize: 1 << 20 });
    expect(o.mime).toBe('application/octet-stream');
    expect(hex(o.bytes)).toBe(hex(data));
  });

  it('rejects an envelope whose ephemeral key is not a valid point', async () => {
    const { a, b, ta, tb } = await pairedDevices();
    const e = (await sealFile(a, tb, { bytes: randomData(100, 8), name: 'x', mime: 'text/plain' })).envelope.slice();
    e[23] = 0x05; // not a SEC1 compressed-point prefix
    await expect(openFile(b, [ta], e, new ReplayGuard(new MemoryStore()), { maxSize: 1 << 20 })).rejects.toMatchObject({ reason: 'auth-failed' });
  });

  it('rejects: modified ciphertext, modified header, corrupted tag, truncation, appended bytes', async () => {
    const { a, b, ta, tb } = await pairedDevices();
    const sealed = await sealFile(a, tb, { bytes: randomData(500, 4), name: 'x', mime: 'application/octet-stream' });
    const e = sealed.envelope;
    const mut = (f: (x: Uint8Array) => Uint8Array) => openFile(b, [ta], f(e.slice()), new ReplayGuard(new MemoryStore()), { maxSize: 1 << 20 });
    await expectOpenFailure(mut((x) => { x[HEADER_BYTES + 50] ^= 1; return x; }), 'auth-failed');
    await expectOpenFailure(mut((x) => { x[30] ^= 1; return x; }), 'auth-failed'); // inside enc
    await expectOpenFailure(mut((x) => { x[x.length - 1] ^= 0x80; return x; }), 'auth-failed');
    await expectOpenFailure(mut((x) => x.slice(0, x.length - 20)), 'auth-failed');
    await expectOpenFailure(mut((x) => new Uint8Array([...x, 0])), 'auth-failed');
    await expectOpenFailure(mut((x) => { x[5] = 9; return x; }), 'bad-version');
  });

  it('rejects: wrong recipient, unknown or revoked sender, changed sender key, impersonated name', async () => {
    const { a, b, ta, tb, sb } = await pairedDevices();
    const c = await new SecurityStore(new MemoryStore()).identity();
    const sealed = await sealFile(a, tb, { bytes: randomData(100, 5), name: 'x', mime: 'text/plain' });
    await expectOpenFailure(openFile(c, [ta], sealed.envelope, new ReplayGuard(new MemoryStore()), { maxSize: 1 << 20 }), 'not-for-me');
    await expectOpenFailure(openFile(b, [], sealed.envelope, new ReplayGuard(new MemoryStore()), { maxSize: 1 << 20 }), 'unknown-sender');
    await sb.revoke(a.id);
    await expectOpenFailure(openFile(b, await sb.trusted(), sealed.envelope, new ReplayGuard(new MemoryStore()), { maxSize: 1 << 20 }), 'unknown-sender');
    // A device C claiming to be A (same display name, A's id in the header) cannot authenticate.
    const fakeA: DeviceIdentity = { ...c, id: a.id };
    const forged = await sealFile(fakeA, tb, { bytes: randomData(100, 6), name: 'x', mime: 'text/plain' });
    await expectOpenFailure(openFile(b, [ta], forged.envelope, new ReplayGuard(new MemoryStore()), { maxSize: 1 << 20 }), 'auth-failed');
  });

  it('replay: the same envelope is delivered once; a fresh envelope of the same file is accepted; stale envelopes are rejected', async () => {
    const { a, b, ta, tb } = await pairedDevices();
    const guard = new ReplayGuard(new MemoryStore());
    const data = randomData(80, 7);
    const s1 = await sealFile(a, tb, { bytes: data, name: 'x', mime: 'text/plain' });
    await openFile(b, [ta], s1.envelope, guard, { maxSize: 1 << 20 });
    await expectOpenFailure(openFile(b, [ta], s1.envelope, guard, { maxSize: 1 << 20 }), 'replay');
    const s2 = await sealFile(a, tb, { bytes: data, name: 'x', mime: 'text/plain' });
    expect(hex(s2.envelope.slice(23, HEADER_BYTES))).not.toBe(hex(s1.envelope.slice(23, HEADER_BYTES))); // fresh ephemeral key → fresh key/nonce
    await openFile(b, [ta], s2.envelope, guard, { maxSize: 1 << 20 });
    const old = await sealFile(a, tb, { bytes: data, name: 'x', mime: 'text/plain', now: Date.now() - 40 * 86400000 });
    await expectOpenFailure(openFile(b, [ta], old.envelope, guard, { maxSize: 1 << 20 }), 'stale');
  });

  it('decompression is bounded (no decompression bomb)', async () => {
    const { a, b, ta, tb } = await pairedDevices();
    const zeros = new Uint8Array(200000);
    const s = await sealFile(a, tb, { bytes: zeros, name: 'z', mime: 'application/octet-stream' });
    expect(s.envelope.length).toBeLessThan(2000);
    await expectOpenFailure(openFile(b, [ta], s.envelope, new ReplayGuard(new MemoryStore()), { maxSize: 100000 }), 'too-large');
  });
});

describe('V8 authenticated repair messages', () => {
  it('the sealed-transfer marker survives the receiver’s filename sanitiser', async () => {
    const { sanitizeFilename, sanitizeMime } = await import('../src/protocol/metadata');
    expect(sanitizeMime(SEALED_MIME)).toBe(SEALED_MIME); // the sender's downgrade guard and the receiver compare this value
    const { senderIdFromMetaName } = await import('../src/security/names');
    expect(senderIdFromMetaName(sanitizeFilename(sealedMetaName('0123456789abcdef')))).toBe('0123456789abcdef');
  });

  const key = randomData(32, 9);
  const sha = randomData(32, 10);
  const need = encodeRepairMessage({ type: 'need', pass: 1, noMeta: false, needs: [{ g: 0, need: 2 }] });
  const done = encodeRepairMessage({ type: 'done', pass: 2 });

  it('valid tags verify; forged, cross-transfer and wrong-key tags do not', () => {
    const a = authenticateRepair(done, key, 0x51601234, sha);
    expect(a.length).toBe(done.length + 16);
    expect(verifyRepair(a, key, 0x51601234, sha)).toMatchObject({ message: { type: 'done' }, authenticated: true });
    expect(verifyRepair(a, key, 0x51601235, sha)).toBeNull(); // another transfer
    expect(verifyRepair(a, key, 0x51601234, randomData(32, 11))).toBeNull(); // another envelope
    expect(verifyRepair(a, randomData(32, 12), 0x51601234, sha)).toBeNull();
    const f = a.slice();
    f[2] ^= 1;
    expect(verifyRepair(f, key, 0x51601234, sha)).toBeNull();
  });

  it('an encrypted-transfer sender ignores a plain DONE and a plain NEED, but honours a plain NEED for the description', () => {
    expect(acceptForSealed(verifyRepair(done, key, 1, sha))).toBe(false);
    expect(acceptForSealed(verifyRepair(need, key, 1, sha))).toBe(false);
    const noMeta = encodeRepairMessage({ type: 'need', pass: 1, noMeta: true, needs: [] });
    expect(acceptForSealed(verifyRepair(noMeta, key, 1, sha))).toBe(true);
    expect(acceptForSealed(verifyRepair(authenticateRepair(need, key, 1, sha), key, 1, sha))).toBe(true);
  });
});

/** Two pairing sessions joined by an ideal (or lossy / tampering) message channel. */
async function pairDirect(o: { codeA?: string; codeB?: string; drop?: (from: 'joiner' | 'shower', n: number) => boolean; tamper?: (p: Uint8Array) => Uint8Array }) {
  const ia = await new SecurityStore(new MemoryStore()).identity();
  const ib = await new SecurityStore(new MemoryStore()).identity();
  let t = 0;
  const timers = new Map<number, { at: number; cb: () => void }>();
  let tid = 1;
  const queue: Array<() => Promise<void>> = [];
  let joiner: PairingSession, shower: PairingSession;
  const counts = { joiner: 0, shower: 0 };
  const io = (who: 'joiner' | 'shower'): PairingIO => ({
    now: () => t,
    setTimer: (ms, cb) => { timers.set(tid, { at: t + ms, cb }); return tid++; },
    clearTimer: (id) => void timers.delete(id),
    send: async (sid, _seq, payload) => {
      t += 300;
      const n = ++counts[who];
      if (o.drop?.(who, n)) return;
      const p = o.tamper ? o.tamper(payload) : payload;
      queue.push(() => (who === 'joiner' ? shower : joiner).handle(sid, p));
    },
  });
  const code = newPairingCode();
  joiner = new PairingSession({ role: 'joiner', code: o.codeA ?? code, me: ia, myName: 'Laptop', io: io('joiner'), marginMs: 500 });
  shower = new PairingSession({ role: 'shower', code: o.codeB ?? code, me: ib, myName: 'iPhone', io: io('shower') });
  shower.start();
  joiner.start();
  for (let step = 0; step < 400; step++) {
    await Promise.resolve();
    const job = queue.shift();
    if (job) { await job(); continue; }
    const next = [...timers.entries()].sort((x, y) => x[1].at - y[1].at)[0];
    if (!next) break;
    timers.delete(next[0]);
    t = Math.max(t, next[1].at);
    next[1].cb();
  }
  await new Promise((r) => setTimeout(r, 10));
  return { joiner, shower, ia, ib };
}

describe('V8 pairing protocol (SPAKE2 + identity exchange)', () => {
  it('same code: both sides authenticate each other\'s identity keys and derive the same control key', async () => {
    const { joiner, shower, ia, ib } = await pairDirect({});
    expect(joiner.state).toBe('verified');
    expect(shower.state).toBe('verified');
    expect(joiner.result!.peer.id).toBe(ib.id);
    expect(shower.result!.peer.id).toBe(ia.id);
    expect(joiner.result!.peer.name).toBe('iPhone');
    expect(hex(joiner.result!.controlKey)).toBe(hex(shower.result!.controlKey));
    expect(joiner.result!.acknowledged).toBe(true);
  });

  it('wrong code: aborts on both sides, nothing to trust', async () => {
    const { joiner, shower } = await pairDirect({ codeA: '123456', codeB: '654321' });
    expect(joiner.state).toBe('failed');
    expect(joiner.failure).toBe('wrong-code');
    expect(joiner.result).toBeNull();
    expect(shower.result).toBeNull();
  });

  it('a tampering relay (man in the middle without the code) is detected', async () => {
    const { joiner, shower } = await pairDirect({ tamper: (p) => { const x = p.slice(); if (x[1] === 2) x[40] ^= 1; return x; } });
    expect(joiner.state).toBe('failed');
    expect(joiner.result).toBeNull();
    expect(shower.state).not.toBe('verified');
  });

  it('lost messages are recovered by bounded retries', async () => {
    const r1 = await pairDirect({ drop: (who, n) => who === 'shower' && n === 1 }); // first P2 lost
    expect(r1.joiner.state).toBe('verified');
    expect(r1.shower.state).toBe('verified');
    const r2 = await pairDirect({ drop: (who) => who === 'shower' && false });
    expect(r2.joiner.state).toBe('verified');
    // Every P4 lost: the joiner still verified the shower (cB), but reports no acknowledgement.
    const r3 = await pairDirect({ drop: (who, n) => who === 'shower' && n >= 2 });
    expect(r3.joiner.state).toBe('verified');
    expect(r3.joiner.result!.acknowledged).toBe(false);
    // Nothing ever answers: the joiner gives up.
    const r4 = await pairDirect({ drop: (who) => who === 'joiner' });
    expect(r4.joiner.state).toBe('failed');
    expect(r4.joiner.failure).toBe('no-answer');
  });

  it('codes are 6 random digits', () => {
    for (let i = 0; i < 50; i++) expect(validCode(newPairingCode())).toBe(true);
    expect(validCode('12345')).toBe(false);
    expect(() => new PairingSession({ role: 'joiner', code: '12a456', me: null as never, myName: '', io: null as never })).toThrow();
  });

  it('acoustic: pairing over rendered quiet control bursts between two simulated devices', async () => {
    const ia = await new SecurityStore(new MemoryStore()).identity();
    const ib = await new SecurityStore(new MemoryStore()).identity();
    let joiner: PairingSession | null = null, shower: PairingSession | null = null;
    const engine = (who: 'joiner' | 'shower') => new ReceiverEngine({ profiles: [], sampleRate: 48000, maxFileSize: 1 << 16, acceptData: false, quiet6: [Q6_CONTROL_BAND] }, (e) => {
      if (e.kind === 'control' && e.origin.kind === 'q6') void (who === 'joiner' ? joiner : shower)?.handle(e.frame.transferId, e.frame.payload);
    });
    const sim = new AcousticSim(engine('joiner'), engine('shower'), { selfEcho: 0.3 });
    const io = (side: 'a' | 'b'): PairingIO => {
      const s = sim.io(side);
      return { now: s.now, setTimer: s.setTimer, clearTimer: s.clearTimer, send: (sid, seq, p) => s.transmit(renderQ6Control(sid, seq, p, 0.35)) };
    };
    const code = newPairingCode();
    joiner = new PairingSession({ role: 'joiner', code, me: ia, myName: 'Laptop', io: io('a') });
    shower = new PairingSession({ role: 'shower', code, me: ib, myName: 'iPhone', io: io('b') });
    shower.start();
    joiner.start();
    await sim.run(() => joiner!.state !== 'exchanging' && shower!.state !== 'waiting' && shower!.state !== 'exchanging', 40);
    expect(joiner.state).toBe('verified');
    expect(shower.state).toBe('verified');
    expect(hex(joiner.result!.controlKey)).toBe(hex(shower.result!.controlKey));
    expect(joiner.elapsedMs).toBeLessThan(15000);
    // Air time of the four messages (24-byte names): about 5 s of DBPSK control bursts.
    expect(PairingSession.airtimeMs()).toBeGreaterThan(3000);
  }, 60000);
});

describe('V8 encrypted transfer through the acoustic pipeline (simulated two-device channel)', () => {
  it('acoustic: 1.41 KiB encrypted, damaged first pass, authenticated NEED/DONE, then decrypted and verified', async () => {
    const { a, b, ta, tb, controlKey } = await pairedDevices();
    const data = randomData(1444, 21);
    const sealed = await sealFile(a, tb, { bytes: data, name: 'secret.bin', mime: 'application/octet-stream' });
    const plainNeedsSeen: string[] = [];
    let envelopeSha: Uint8Array | null = null;
    const p = await repairPair({
      bytes: sealed.envelope,
      name: sealedMetaName(a.id),
      mime: SEALED_MIME,
      profile: getQ6Profile('q6-fast')!,
      protection: { ratio: 0.125, min: 1, groupMax: 32 },
      controlKeys: { [a.id]: controlKey },
      damage: (bst, pass) => pass === 1 && bst.kind === 'data' && bst.seq < 2,
      verifyControl: (payload, transferId) => {
        const v = verifyRepair(payload, controlKey, transferId, envelopeSha);
        if (v && !v.authenticated) plainNeedsSeen.push(v.message.type);
        return acceptForSealed(v) ? v!.message : null;
      },
    });
    envelopeSha = p.plan.info.sha256;
    p.sender.start();
    await p.sim.run(p.finished, 120);
    expect(p.sender.state).toBe('confirmed');
    expect(plainNeedsSeen).toEqual([]);
    expect(p.requester!.log.every((l) => l.authenticated)).toBe(true);
    const received = p.verifiedFile()!;
    expect(hex(received)).toBe(hex(sealed.envelope));
    const opened = await openFile(b, [ta], received, new ReplayGuard(new MemoryStore()), { maxSize: 1 << 20 });
    expect(hex(opened.bytes)).toBe(hex(data));
    expect(opened.name).toBe('secret.bin');
  }, 120000);

  it('acoustic: a forged plain DONE from a third device cannot confirm an encrypted transfer', async () => {
    const { a, tb, controlKey } = await pairedDevices();
    const sealed = await sealFile(a, tb, { bytes: randomData(700, 22), name: 'x', mime: 'text/plain' });
    let accepted = 0;
    const p = await repairPair({
      bytes: sealed.envelope,
      name: sealedMetaName(a.id),
      mime: SEALED_MIME,
      protection: { ratio: 0.25, min: 2, groupMax: 32 },
      // The receiver has no key (an impostor answering in its place): its replies are plain.
      verifyControl: (payload, transferId) => {
        const v = verifyRepair(payload, controlKey, transferId, p.plan.info.sha256);
        if (acceptForSealed(v)) accepted++;
        return acceptForSealed(v) ? v!.message : null;
      },
    });
    p.sender.start();
    await p.sim.run(p.finished, 120);
    expect(accepted).toBe(0);
    expect(p.sender.state).not.toBe('confirmed');
  }, 120000);
});

describe('V8.2 secure completion across the acoustic channel', () => {
  for (const accept of [true, false]) {
    it(`requires authenticated envelope opening before DONE (recipient accepts: ${accept})`, async () => {
      const { a, b, ta, tb, controlKey } = await pairedDevices();
      const bytes = randomData(800, 82);
      const envelope = (await sealFile(a, tb, { bytes, name: 'v82.bin', mime: 'application/octet-stream' })).envelope;
      let opened = false;
      const pair = await repairPair({
        bytes: envelope, name: sealedMetaName(a.id), mime: SEALED_MIME, v82: true,
        profile: getQ6Profile('q6-speed')!,
        protection: { ratio: 0.125, min: 1, groupMax: 32 },
        controlKeys: { [a.id]: controlKey },
        verifyControl: (payload, tid) => {
          const v = verifyRepair(payload, controlKey, tid, pair.plan.info.sha256);
          return v?.authenticated ? v.message : null;
        },
        verifySecure: async (received) => {
          try {
            const file = await openFile(b, accept ? [ta] : [], received, new ReplayGuard(new MemoryStore()), { maxSize: 1 << 20 });
            expect(file.bytes).toEqual(bytes);
            opened = true;
            return true;
          } catch (e) {
            if (accept) throw e;
            return false;
          }
        },
      });
      pair.sender.start();
      await pair.sim.run(pair.finished, 80);
      expect(pair.verifiedFile()).toEqual(envelope);
      expect(opened).toBe(accept);
      expect(pair.sender.state).toBe(accept ? 'confirmed' : 'unconfirmed');
      expect(pair.requester!.log.some((q) => q.message === 'done' && q.authenticated)).toBe(accept);
      if (accept) expect(pair.requester!.log[0].t).toBeGreaterThanOrEqual(pair.verifiedAt()!);
    }, 60_000);
  }
});
