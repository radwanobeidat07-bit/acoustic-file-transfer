// Real-time end-to-end test of the BUILT app: two copies of dist/assets/decoder.worker-*.js
// (one sender, one receiver) run in Node worker threads and exchange audio through a
// simulated air gap in real time. Exercises the shipped session host, worker messages,
// real timers and the playback/tx-done handshake. Usage: npm run e2e:built [bytes] [strategy]
import { Worker } from 'node:worker_threads';
import { readdirSync } from 'node:fs';
import { createHash, randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
const assets = fileURLToPath(new URL('../dist/assets/', import.meta.url));
const bundle = assets + readdirSync(assets).find((f) => /^decoder\.worker-.*\.js$/.test(f));
const size = Number(process.argv[2] ?? 6000);
const profiles = undefined; // engine default: every built-in profile
const SR = 48000, CHUNK = 2048;
const mk = () => new Worker(new URL('./wt-host.mjs', import.meta.url), { workerData: { bundle } });
const A = mk(), B = mk();                      // A = sender, B = receiver
const inputs = { A: [], B: [] };              // scheduled segments {start, samples}
let clock = 0, file = null, senderState = null, lastStatus = '';
const t0 = Date.now();
function schedule(to, samples, gain) { inputs[to].push({ start: clock + 720, samples: gain === 1 ? samples : samples.map((v) => v * gain) }); }
function onMsg(who, w) {
  const other = who === 'A' ? 'B' : 'A';
  w.on('message', (m) => {
    if (m.type === 'transmit') {
      schedule(other, m.samples, 1); schedule(who, m.samples, 0.4);
      const durMs = (m.samples.length / SR) * 1000 + 15;
      setTimeout(() => w.postMessage({ type: 'tx-done', id: m.id }), durMs);
    } else if (m.type === 'file') file = m;
    else if (m.type === 'session' && m.sender) { senderState = m.sender; if (m.sender.statusText !== lastStatus) { lastStatus = m.sender.statusText; console.log(`${((Date.now()-t0)/1000).toFixed(1)}s sender: ${lastStatus}`); } }
    else if (m.type === 'error') console.log(who, 'ERROR', m.message);
  });
}
onMsg('A', A); onMsg('B', B);
await Promise.all([A, B].map((w) => new Promise((r) => w.once('message', r))));
const bytes = new Uint8Array(randomBytes(size));
B.postMessage({ type: 'init', profiles, sampleRate: SR, maxFileSize: 1 << 20, detectionThreshold: 0.5 });
B.postMessage({ type: 'session-init', init: { role: 'receiver', maxFileSize: 1 << 20, amplitude: 0.7, turnaroundMs: 250, timing: 'v3.2' } });
A.postMessage({ type: 'init', profiles, sampleRate: SR, maxFileSize: 1 << 20, detectionThreshold: 0.5, acceptData: false });
A.postMessage({ type: 'session-init', init: { role: 'sender', name: 'e2e.bin', mime: '', bytes, preference: 'auto', compression: 'auto', maxFileSize: 1 << 20, amplitude: 0.7, turnaroundMs: 250, adaptive: true, experimental256: false, probe: 'auto', strategy: process.argv[3] ?? 'auto', timing: 'v3.2', cache: null } });
// Feed microphone audio in real time (both devices hear the air + a little noise).
await new Promise((resolve) => {
  const iv = setInterval(() => {
    for (const who of ['A', 'B']) {
      const out = new Float32Array(CHUNK);
      for (const s of inputs[who]) { const a = Math.max(clock, s.start), b = Math.min(clock + CHUNK, s.start + s.samples.length); for (let t = a; t < b; t++) out[t - clock] += s.samples[t - s.start]; }
      for (let i = 0; i < CHUNK; i++) out[i] += (Math.random() - 0.5) * 0.002;
      inputs[who] = inputs[who].filter((s) => s.start + s.samples.length > clock + CHUNK);
      (who === 'A' ? A : B).postMessage({ type: 'samples', samples: out }, [out.buffer]);
    }
    clock += CHUNK;
    const done = senderState && ['complete', 'failed', 'cancelled', 'interrupted'].includes(senderState.state);
    if ((done && file) || (done && senderState.state !== 'complete') || Date.now() - t0 > 90000) { clearInterval(iv); setTimeout(resolve, 600); }
  }, (CHUNK / SR) * 1000);
});
const h = (x) => createHash('sha256').update(x).digest('hex');
console.log('sender final state:', senderState?.state, '| receiverConfirmed:', senderState?.receiverConfirmed, '| strategy:', senderState?.strategy, '| config:', senderState?.config?.label, '| session time:', ((senderState?.elapsedMs ?? 0) / 1000).toFixed(2), 's');
console.log('receiver file:', file ? `${file.bytes.length} bytes, byte-identical: ${h(Buffer.from(file.bytes)) === h(Buffer.from(bytes))}` : 'none');
console.log('elapsed (real time):', ((Date.now() - t0) / 1000).toFixed(1), 's');
process.exit(file && senderState?.receiverConfirmed ? 0 : 1);
