// Real-time end-to-end test of the BUILT app's V4 link mode: two copies of
// dist/assets/decoder.worker-*.js run in Node worker threads ("Nearby devices" mode) and
// exchange audio through a simulated air gap in real time — discovery, connection with
// consent, a file offer, the transfer, and a file in the opposite direction.
// Exercises the shipped worker, link-cmd messages, real timers and playback/tx-done.
// Usage: npm run e2e:v4 [bytes]
import { Worker } from 'node:worker_threads';
import { readdirSync } from 'node:fs';
import { createHash, randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
const assets = fileURLToPath(new URL('../dist/assets/', import.meta.url));
const bundle = assets + readdirSync(assets).find((f) => /^decoder\.worker-.*\.js$/.test(f));
const size = Number(process.argv[2] ?? 3000);
const SR = 48000, CHUNK = 2048;
const mk = () => new Worker(new URL('./wt-host.mjs', import.meta.url), { workerData: { bundle } });
const W = { A: mk(), B: mk() };
const inputs = { A: [], B: [] };
const snap = { A: null, B: null };
const files = { A: [], B: [] };
let clock = 0;
const t0 = Date.now();
const log = (m) => console.log(`${((Date.now() - t0) / 1000).toFixed(1)}s ${m}`);
function schedule(to, samples, gain) { inputs[to].push({ start: clock + 720, samples: gain === 1 ? samples : samples.map((v) => v * gain) }); }
const lastStatus = { A: '', B: '' };
for (const who of ['A', 'B']) {
  const other = who === 'A' ? 'B' : 'A';
  W[who].on('message', (m) => {
    if (m.type === 'transmit') {
      schedule(other, m.samples, 1); schedule(who, m.samples, 0.4);
      setTimeout(() => W[who].postMessage({ type: 'tx-done', id: m.id }), (m.samples.length / SR) * 1000 + 15);
    } else if (m.type === 'link') {
      snap[who] = m.link;
      if (m.error) log(`${who} ERROR ${m.error}`);
      if (m.link.statusText !== lastStatus[who]) { lastStatus[who] = m.link.statusText; log(`${who}: ${m.link.statusText}`); }
    } else if (m.type === 'file') files[who].push(m);
    else if (m.type === 'error') log(`${who} ERROR ${m.message}`);
  });
}
await Promise.all(Object.values(W).map((w) => new Promise((r) => w.once('message', r))));
const init = (name, discoverable) => ({ role: 'link', name, discoverable, maxFileSize: 1 << 20, amplitude: 0.7, preference: 'auto', compression: 'auto', turnaroundMs: 250, timing: 'v3.2', reuseSession: true });
for (const [who, name, disc] of [['A', 'Laptop', false], ['B', 'Phone', true]]) {
  W[who].postMessage({ type: 'init', sampleRate: SR, maxFileSize: 1 << 20, detectionThreshold: 0.5 });
  W[who].postMessage({ type: 'session-init', init: init(name, disc) });
}
const cmd = (who, command, transfer = []) => W[who].postMessage({ type: 'link-cmd', command }, transfer);
const iv = setInterval(() => {
  for (const who of ['A', 'B']) {
    const out = new Float32Array(CHUNK);
    for (const s of inputs[who]) { const a = Math.max(clock, s.start), b = Math.min(clock + CHUNK, s.start + s.samples.length); for (let t = a; t < b; t++) out[t - clock] += s.samples[t - s.start]; }
    for (let i = 0; i < CHUNK; i++) out[i] += (Math.random() - 0.5) * 0.002;
    inputs[who] = inputs[who].filter((s) => s.start + s.samples.length > clock + CHUNK);
    W[who].postMessage({ type: 'samples', samples: out }, [out.buffer]);
  }
  clock += CHUNK;
}, (CHUNK / SR) * 1000);
const until = (pred, sec, what) => new Promise((resolve, reject) => {
  const start = Date.now();
  const t = setInterval(() => { if (pred()) { clearInterval(t); resolve(); } else if (Date.now() - start > sec * 1000) { clearInterval(t); reject(new Error(`timeout: ${what}`)); } }, 100);
});
const h = (x) => createHash('sha256').update(x).digest('hex');
let ok = false;
try {
  await until(() => snap.A && snap.B, 5, 'link snapshots');
  cmd('A', { cmd: 'scan' });
  await until(() => snap.A?.nearby.some((d) => d.name === 'Phone') && !snap.A.scanning, 30, 'discovery');
  const phone = snap.A.nearby.find((d) => d.name === 'Phone');
  log(`A found "${phone.name}" (${phone.id}, signal ${phone.signal?.snrDb.toFixed(0)} dB SNR)`);
  cmd('A', { cmd: 'connect', id: phone.rawId });
  await until(() => snap.B?.incomingRequest, 30, 'connection prompt on B');
  log(`B prompt: "${snap.B.incomingRequest.name}" wants to connect → Accept`);
  cmd('B', { cmd: 'accept' });
  await until(() => snap.A?.state === 'connected' && snap.B?.state === 'connected', 30, 'connected');
  const f1 = new Uint8Array(randomBytes(size));
  cmd('A', { cmd: 'enqueue', files: [{ name: 'a-to-b.bin', mime: '', bytes: f1 }] }, [f1.slice().buffer]);
  await until(() => snap.B?.incomingOffer, 30, 'offer on B');
  cmd('B', { cmd: 'acceptOffer' });
  await until(() => snap.A?.queue[0]?.state === 'complete' && files.B.length === 1, 90, 'file A→B');
  const f2 = new Uint8Array(randomBytes(700));
  cmd('B', { cmd: 'enqueue', files: [{ name: 'b-to-a.bin', mime: '', bytes: f2 }] }, [f2.slice().buffer]);
  await until(() => snap.A?.incomingOffer, 30, 'offer on A');
  cmd('A', { cmd: 'acceptOffer' });
  await until(() => snap.B?.queue[0]?.state === 'complete' && files.A.length === 1, 90, 'file B→A');
  const same1 = h(Buffer.from(files.B[0].bytes)) === h(Buffer.from(f1));
  const same2 = h(Buffer.from(files.A[0].bytes)) === h(Buffer.from(f2));
  log(`A→B ${size} B: receiver-confirmed in ${(snap.A.queue[0].confirmedMs / 1000).toFixed(2)} s [${snap.A.queue[0].strategy}], byte-identical ${same1}`);
  log(`B→A 700 B: receiver-confirmed in ${(snap.B.queue[0].confirmedMs / 1000).toFixed(2)} s [${snap.B.queue[0].strategy}], byte-identical ${same2}`);
  log(`A received files: ${files.A.length} (own echo not reassembled: ${files.A.every((f) => f.name !== 'a-to-b.bin')})`);
  cmd('A', { cmd: 'disconnect' });
  await until(() => snap.B?.state === 'disconnected', 15, 'disconnect');
  log('disconnected on both sides');
  ok = same1 && same2;
} catch (e) {
  log(`FAILED: ${e.message}`);
}
clearInterval(iv);
process.exit(ok ? 0 : 1);
