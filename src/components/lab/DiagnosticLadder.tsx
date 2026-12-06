/**
 * V9.2 Developer → Diagnostic ladder.
 *
 * Every figure is a live measurement from this device's receiver (whichever is listening: Home →
 * Receive, or Chats/Nearby). A stage with no data says "unavailable", never a guess. The first
 * stage that shows no activity is where reception stops. Transmit tests play real sounds from this
 * device; their RESULT can only be seen on the other device's ladder (this device cannot hear itself
 * reliably while it plays).
 */
import { useEffect, useRef, useState } from 'react';
import { usePlatform } from '../../platform/usePlatform';
import { platform } from '../../platform/runtime';
import { micDiagnosticsText } from '../../audio/microphone';
import { renderTestTones } from '../../modem/quiet/testTones';
import { supportedTestTones } from '../QuietCommon';
import { buildInfoText } from '../../version';
import { copyText } from '../../v71/report';
import { formatShortId } from '../../platform/appFrame';

const dbfs = (x: number | null | undefined) => (x == null || !Number.isFinite(x) ? 'unavailable' : `${x.toFixed(1)} dBFS`);

interface Stage { n: number; name: string; value: string; ok: boolean | null; hint: string }

function stages(): Stage[] {
  const rx = platform.activeReceiver();
  const d = rx?.diagnostics ?? null;
  const pipe = platform.pipeline();
  const snap = platform.lastSnapshot;
  const node = platform.node;
  const q = snap?.quiet6 ?? null;
  const detections = q ? q.bands.reduce((a, b) => a + b.detections, 0) : null;
  const headerRejected = q ? q.bands.reduce((a, b) => a + b.headerFailures, 0) : null;
  const bandBest = q ? q.bands.reduce((best, b) => (b.bandRmsDb > (best?.bandRmsDb ?? -Infinity) ? b : best), q.bands[0]) : null;
  const listening = !!rx;
  const s: Stage[] = [
    {
      n: 1, name: 'Microphone',
      value: !listening ? 'not listening' : `permission ${d?.permission ?? 'unknown'} · track ${d?.trackState ?? 'unknown'}${d?.trackMuted ? ' (muted)' : ''} · ${rx?.inputLabel ?? 'input unknown'} · context ${d?.contextState ?? 'unknown'} · ${rx?.captureRate ?? '?'} Hz`,
      ok: !listening ? null : d?.trackState === 'live' && !d?.trackMuted && d?.contextState === 'running',
      hint: 'Start listening. If the track is muted or ended, another app or the system holds the microphone.',
    },
    {
      n: 2, name: 'Samples reaching the audio processor',
      value: pipe ? `${pipe.micFrames.toLocaleString()} samples (${(pipe.micFrames / pipe.sampleRate).toFixed(1)} s)` : 'unavailable',
      ok: pipe ? pipe.micFrames > 0 : null,
      hint: 'No samples: the audio worklet is not running (browser paused audio, or capture failed).',
    },
    {
      n: 3, name: 'Samples processed by the decoder',
      value: pipe ? `${pipe.decoderSamples === null ? 'not reporting' : `${(pipe.decoderSamples / pipe.sampleRate).toFixed(1)} s`}${pipe.backlogSec !== null ? ` · ${pipe.backlogSec.toFixed(1)} s behind` : ''}${snap ? ` · CPU ${snap.processingLoad.toFixed(0)} % of real time` : ''} — ${pipe.state}` : 'unavailable',
      ok: pipe ? pipe.state === 'running' : null,
      hint: pipe?.detail ?? 'The decoder must report processed audio.',
    },
    {
      n: 4, name: 'Input level and quiet-band energy',
      value: snap ? `raw ${dbfs(snap.inputRmsDb)} (peak ${dbfs(snap.inputPeakDb)})${bandBest ? ` · strongest quiet band ${bandBest.label}: ${dbfs(bandBest.bandRmsDb)}, noise floor ${dbfs(bandBest.noiseFloorDb)}` : ''}` : 'unavailable',
      ok: snap ? Number.isFinite(snap.inputRmsDb) && snap.inputRmsDb > -110 : null,
      hint: 'Speak near the microphone: the raw level must move. During a transmission the quiet-band level must rise above its noise floor; if it does not, the sound does not reach this microphone at those frequencies (volume, distance, speaker or microphone response).',
    },
    {
      n: 5, name: 'Preamble detections (synchronisation)',
      value: detections === null ? 'unavailable (not listening for the quiet modem)' : `${detections}`,
      ok: detections === null ? null : detections > 0,
      hint: 'Energy but no detections: the signal is too weak or distorted to synchronise.',
    },
    {
      n: 6, name: 'Burst headers decoded / rejected',
      value: q ? `${q.stageCounts.decoded + q.stageCounts.crcFailed} / ${headerRejected}` : 'unavailable',
      ok: q ? q.stageCounts.decoded + q.stageCounts.crcFailed > 0 : null,
      hint: 'Headers rejected: synchronised, but the header did not pass its check (weak signal or interference).',
    },
    {
      n: 7, name: 'Frames valid / CRC failed',
      value: snap ? `${snap.frames.valid} / ${snap.frames.corrupt}` : 'unavailable',
      ok: snap ? snap.frames.valid > 0 : null,
      hint: 'CRC failures: the frame was received but damaged.',
    },
    {
      n: 8, name: 'Application frames accepted / rejected',
      value: node ? `${node.stats.framesIn} / ${node.stats.malformed} malformed · ${node.stats.authFailures} failed authentication · ${node.stats.duplicates} duplicates · ${node.stats.replays} replays` : 'unavailable',
      ok: node ? node.stats.framesIn > 0 : null,
      hint: 'Valid frames but nothing accepted: the frames were file data (normal for file transfers), or were rejected for the reasons shown.',
    },
    {
      n: 9, name: 'Announcements received / devices heard / connected',
      value: node ? `${node.stats.hellosIn} / ${node.peers.size} / ${[...node.peers.keys()].filter((id) => node.linkState(id).state === 'connected').length}` : 'unavailable',
      ok: node ? node.stats.hellosIn > 0 : null,
      hint: 'Announce from the other device (Nearby → Announce this device).',
    },
  ];
  return s;
}

/** Live input waveform and spectrum from the listening receiver's AnalyserNode (no estimates). */
function Scope() {
  const ref = useRef<HTMLCanvasElement>(null);
  const [state, setState] = useState('');
  useEffect(() => {
    let raf = 0;
    let last = 0;
    const draw = (t: number) => {
      raf = requestAnimationFrame(draw);
      if (t - last < 100) return;
      last = t;
      const c = ref.current;
      const an = platform.activeReceiver()?.analyser;
      if (!c) return;
      const g = c.getContext('2d');
      if (!g) return;
      const W = c.width, H = c.height;
      g.clearRect(0, 0, W, H);
      const css = getComputedStyle(c);
      g.strokeStyle = css.getPropertyValue('--border') || '#ccc';
      g.strokeRect(0.5, 0.5, W - 1, H - 1);
      if (!an) { setState('Not listening: no live input.'); return; }
      setState('');
      const td = new Float32Array(an.fftSize);
      an.getFloatTimeDomainData(td);
      const half = H * 0.4;
      g.strokeStyle = css.getPropertyValue('--muted') || '#888';
      g.beginPath();
      for (let x = 0; x < W; x++) {
        const v = td[Math.floor((x / W) * td.length)] ?? 0;
        const y = half / 2 - Math.max(-1, Math.min(1, v * 8)) * (half / 2);
        if (x) g.lineTo(x, y); else g.moveTo(x, y);
      }
      g.stroke();
      const fd = new Float32Array(an.frequencyBinCount);
      an.getFloatFrequencyData(fd);
      const nyq = an.context.sampleRate / 2;
      const top = half + 8, h = H - top - 14;
      // Quiet band (16–21 kHz) shaded.
      g.fillStyle = 'rgba(14,124,110,0.10)';
      g.fillRect((16000 / nyq) * W, top, ((Math.min(21000, nyq) - 16000) / nyq) * W, h);
      g.strokeStyle = css.getPropertyValue('--accent') || '#0e7c6e';
      g.beginPath();
      for (let x = 0; x < W; x++) {
        const db = fd[Math.floor((x / W) * fd.length)] ?? -140;
        const y = top + h * Math.min(1, Math.max(0, (-20 - db) / 120));
        if (x) g.lineTo(x, y); else g.moveTo(x, y);
      }
      g.stroke();
      g.fillStyle = css.getPropertyValue('--muted') || '#888';
      g.font = '10px system-ui';
      for (let k = 0; k <= nyq / 1000; k += 4) g.fillText(`${k}`, (k * 1000 / nyq) * W + 2, H - 2);
    };
    raf = requestAnimationFrame(draw);
    return () => cancelAnimationFrame(raf);
  }, []);
  return (
    <div>
      <canvas ref={ref} width={640} height={220} className="scope" aria-label="Live microphone waveform (top) and spectrum 0 kHz to Nyquist (bottom; shaded: quiet band)" />
      <p className="small muted">Top: live waveform (×8). Bottom: spectrum in dBFS (−20 to −140), kHz axis; shaded: 16–21 kHz quiet band. {state}</p>
    </div>
  );
}

export function DiagnosticLadder() {
  const p = usePlatform();
  const [, setTick] = useState(0);
  const [msg, setMsg] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  useEffect(() => {
    const id = window.setInterval(() => setTick((x) => x + 1), 1000);
    return () => window.clearInterval(id);
  }, []);
  const node = p.node;
  const list = stages();
  const firstFail = list.find((s) => s.ok === false);
  const run = async (label: string, f: () => Promise<string>) => {
    p.ensurePlayer(); // inside the tap
    setBusy(label);
    try { setMsg(await f()); } catch (e) { setMsg(`${label}: ${(e as Error).message}`); } finally { setBusy(null); }
  };
  const report = () => {
    const rx = platform.activeReceiver();
    const lines = [
      'Acoustic diagnostic report (no keys, passwords or message contents)',
      buildInfoText(),
      `Report time: ${new Date().toISOString()} · monotonic ${Math.round(performance.now())} ms`,
      '',
      '— Receiver stages —',
      ...list.map((s) => `${s.n}. ${s.name}: ${s.value}${s.ok === false ? '  ← NO ACTIVITY' : ''}`),
      firstFail ? `First stage without activity: ${firstFail.n}. ${firstFail.name}` : 'No failing stage detected.',
      '',
      '— Microphone —',
      rx?.diagnostics ? micDiagnosticsText(rx.diagnostics) : 'not listening',
      '',
      '— Devices —',
      ...(node ? [...node.peers.values()].map((d) => `${d.name} (${formatShortId(d.id)}): ${node.linkState(d.id).label}; heard ${Math.round((performance.now() - d.lastSeen) / 1000)} s ago; caps ${d.caps}`) : []),
      '',
      '— Test frames received —',
      ...(node?.probes.map((x) => `#${x.seq} from ${node.peerName(x.from)} at ${Math.round(x.at)} ms: ${x.intact ? 'intact' : 'WRONG CONTENT'}`) ?? []),
      '',
      '— Recent receiver journal —',
      ...(platform.lastSnapshot?.quiet6?.journal.slice(-20).map((j) => `${j.t.toFixed(2)} s ${j.stage} ${j.frame ?? ''} ${j.outcome ?? j.reason ?? ''} SNR ${j.snrDb?.toFixed(1) ?? '—'} dB`) ?? []),
      '',
      '— Event log (monotonic ms) —',
      ...(node?.log.slice(-60).map((l) => `${Math.round(l.t)} ${l.what}`) ?? []),
    ];
    void copyText(lines.join('\n')).then((ok) => setMsg(ok ? 'Diagnostic report copied.' : 'Copying failed (clipboard not available).'));
  };
  return (
    <section className="card">
      <h3>Diagnostic ladder</h3>
      <p className="small muted">
        Live measurements from this device’s receiver. The first stage marked “no activity” is where reception stops.
        Run the tests in order: the result of a test played by one device appears on the OTHER device’s ladder.
      </p>
      <ol className="ladder">
        {list.map((s) => (
          <li key={s.n} className={s.ok === false ? 'fail' : s.ok ? 'pass' : 'idle'}>
            <strong>{s.name}</strong> — {s.value}
            {s.ok === false && <div className="small">{s.hint}</div>}
          </li>
        ))}
      </ol>
      {firstFail && p.listening && <p className="small" role="status">Reception stops at stage {firstFail.n}: {firstFail.name}.</p>}
      <Scope />
      <h4>Tests (each plays a real sound from this device)</h4>
      <ol className="small">
        <li>Microphone activity: speak or tap near this device. Stages 2 and 4 must change.</li>
        <li>
          Frequency detection:{' '}
          <button type="button" disabled={!!busy} onClick={() => void run('Test tones', async () => {
            const pl = p.ensurePlayer();
            await pl.playNative(renderTestTones(supportedTestTones(pl.sampleRate), pl.sampleRate, Math.min(0.35, platform.amplitude)));
            return 'Test tones played (17.5–21 kHz steps). On the other device: the spectrum must show peaks in the shaded band and stage 4’s quiet-band level must rise.';
          })}>Play quiet test tones</button>
        </li>
        <li>
          Synchronisation and a known frame:{' '}
          <button type="button" disabled={!!busy || !node} onClick={() => void run('Test frame', async () => `Test frame #${await node!.sendProbe()} played. On the other device: stage 5 must increase, then the test frame appears below as “intact”.`)}>Send test frame</button>
        </li>
        <li>
          Announcement:{' '}
          <button type="button" disabled={!!busy || !node} onClick={() => void run('Announce', async () => {
            const r = await node!.announce();
            return r.answered.length ? `Answered by ${r.answered.map((id) => node!.peerName(id)).join(', ')}: two-way confirmed (tests 5 and 6).` : `No answer after ${r.attempts} announcement(s). Check the other device’s stage 9 (did it hear this announcement?).`;
          })}>Announce</button>
        </li>
        <li>Reverse response: a device listed below as “Connected” answered this device (both directions work). “Discovered” means only that this device hears it.</li>
        <li>Two-way messages: send messages in Chats; “Confirmed” ticks are acknowledgements that came back.</li>
      </ol>
      {msg && <p className="small" role="status">{msg}</p>}
      <h4>Test frames received by this device</h4>
      {node && node.probes.length ? (
        <ul className="small">{node.probes.slice(-8).reverse().map((x, i) => <li key={i}>#{x.seq} from {node.peerName(x.from)} — {x.intact ? 'intact' : 'wrong content'}{x.snrDb != null ? ` · SNR ${x.snrDb.toFixed(1)} dB` : ''}</li>)}</ul>
      ) : <p className="small muted">None yet.</p>}
      <h4>Devices and links</h4>
      {node && node.peers.size ? (
        <ul className="small">{[...node.peers.values()].map((d) => { const l = node.linkState(d.id); return <li key={d.id}>{d.name}: <strong>{l.label}</strong> — {l.detail}</li>; })}</ul>
      ) : <p className="small muted">No device heard yet.</p>}
      <div className="buttons"><button type="button" onClick={report}>Copy diagnostic report</button></div>
    </section>
  );
}
