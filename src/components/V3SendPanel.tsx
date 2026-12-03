import { useEffect, useMemo, useRef, useState } from 'react';
import { checkEnvironment } from '../audio/environment';
import { MicReceiver, type SessionCallbacks } from '../audio/receiverSession';
import { PROFILES } from '../modem/profiles';
import { maxFileSize, v3FixedConfig, type AppSettings, type V3Settings } from '../settings';
import type { FromWorker } from '../workers/messages';
import { BENCH_SIZES, BENCH_STORAGE, benchName, benchPayload, loadRecords, saveRecords, type BenchPayloadKind, type BenchRecord } from '../utils/benchmark';
import { formatBytes, formatDuration } from '../utils/bytes';
import { compressionName } from '../utils/compression';
import { APP_VERSION_LABEL } from '../version';
import { loadLinkCache, saveLinkCache } from '../utils/linkCache';
import { BenchmarkLog } from './BenchmarkLog';
import { PreferenceSlider } from './PreferenceSlider';
import { Timeline } from './Timeline';
import { Notice, Progress, Stat } from './ui';

type SessionMsg = Extract<FromWorker, { type: 'session' }>;
const fmtRate = (b: number | null | undefined) => (b == null ? '—' : b >= 1000 ? `${(b / 1000).toFixed(1)} kbit/s` : `${b.toFixed(0)} bit/s`);
const RUN_COLUMNS = ['time', 'appVersion', 'preference', 'strategy', 'escalated', 'robustReplies', 'file', 'originalBytes', 'result', 'startupSec', 'elapsedSec', 'firstAudioSec', 'setupSec', 'dataTxSec', 'retxTxSec', 'controlTxSec', 'waitSec', 'windows', 'retransmittedFrames', 'timeouts', 'originalGoodputBps', 'finalConfig'];
const sec = (ms: number | null | undefined) => (ms == null ? null : Number((ms / 1000).toFixed(2)));

export function V3SendPanel({ settings, onSettings, onBusy }: { settings: AppSettings; onSettings: (s: AppSettings) => void; onBusy: (b: boolean) => void }) {
  const env = useMemo(() => checkEnvironment(), []);
  const [file, setFile] = useState<File | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [sess, setSess] = useState<SessionMsg | null>(null);
  const [running, setRunning] = useState(false);
  const [dragOver, setDragOver] = useState(false);
  const [benchKind, setBenchKind] = useState<BenchPayloadKind>('random');
  const [benchSize, setBenchSize] = useState(10240);
  const [benchSeed, setBenchSeed] = useState(1);
  const [records, setRecords] = useState<BenchRecord[]>(() => loadRecords(BENCH_STORAGE.send));
  const inputRef = useRef<HTMLInputElement>(null);
  const recorded = useRef(false);
  /** Click → first 'transmit' request from the worker (mic, worklet, worker, plan): physical start-up latency. */
  const clickAt = useRef(0);
  const [startupMs, setStartupMs] = useState<number | null>(null);
  const v3 = settings.v3;
  const setV3 = <K extends keyof V3Settings>(k: K, v: V3Settings[K]) => onSettings({ ...settings, v3: { ...v3, [k]: v } });

  const callbacks: SessionCallbacks = useMemo(
    () => ({ onSnapshot: () => {}, onLogs: () => {}, onFile: () => {}, onError: setError, onSession: setSess, onTransmit: () => setStartupMs((v) => v ?? performance.now() - clickAt.current) }),
    [],
  );
  const micRef = useRef<MicReceiver | null>(null);
  micRef.current ??= new MicReceiver(callbacks);
  useEffect(() => () => micRef.current?.reset(), []);
  useEffect(() => onBusy(running), [running, onBusy]);
  useEffect(() => saveRecords(BENCH_STORAGE.send, records), [records]);

  const s = sess?.sender ?? null;
  const done = !!s && ['complete', 'failed', 'cancelled'].includes(s.state);

  // Record every finished session (successes AND failures) and release the microphone.
  useEffect(() => {
    if (!s || !done || recorded.current || !sess?.planInfo) return;
    recorded.current = true;
    const pi = sess.planInfo;
    if (v3.reuseLink && s.state === 'complete') saveLinkCache(s.cacheCandidate);
    const t = s.timing;
    setRecords((r) => [
      ...r,
      {
        time: new Date().toISOString(),
        appVersion: APP_VERSION_LABEL,
        preference: v3.preference,
        strategy: s.strategy,
        escalated: s.escalated,
        robustReplies: s.robustReplies,
        mode: v3.manual,
        timingProfile: v3.timing,
        file: pi.name,
        originalBytes: pi.originalSize,
        payloadBytes: pi.payloadSize,
        compression: compressionName(pi.compression),
        result: s.state === 'complete' && s.receiverConfirmed ? 'receiver-confirmed' : s.state,
        startupSec: sec(startupMs),
        prepSec: sec(pi.prepMs),
        elapsedSec: sec(s.elapsedMs),
        firstAudioSec: sec(t.firstAudioMs),
        setupSec: sec(t.setupMs),
        handshakeTxSec: sec(t.handshakeTxMs),
        probeTxSec: sec(t.probeTxMs),
        dataTxSec: sec(t.dataTxMs),
        retxTxSec: sec(t.retxTxMs),
        controlTxSec: sec(t.controlTxMs),
        waitSec: sec(t.waitMs),
        playbackDoneSec: sec(t.lastDataEndMs),
        confirmedSec: sec(t.confirmedMs),
        windows: s.windows,
        retransmittedFrames: s.retransmittedFrames,
        timeouts: s.timeouts,
        originalGoodputBps: s.state === 'complete' && s.elapsedMs > 0 ? Math.round((pi.originalSize * 8) / (s.elapsedMs / 1000)) : null,
        finalConfig: s.config?.label ?? null,
      },
    ]);
    setTimeout(() => {
      micRef.current?.stop();
      setRunning(false);
    }, 1500);
  }, [s, done, sess, v3, startupMs]);

  const pick = (f: File | null | undefined) => {
    if (f) setFile(f);
  };

  const start = async () => {
    if (!file) return;
    setError(null);
    setSess(null);
    setStartupMs(null);
    clickAt.current = performance.now();
    recorded.current = false;
    const limit = maxFileSize(settings);
    if (file.size > limit) {
      setError(`File is ${formatBytes(file.size)}; the limit is ${formatBytes(limit)} (Advanced settings).`);
      return;
    }
    try {
      const bytes = new Uint8Array(await file.arrayBuffer());
      const cache = v3.reuseLink && v3.manual === 'adaptive' ? loadLinkCache() : null;
      await micRef.current!.start(
        { profiles: PROFILES, maxFileSize: limit, detectionThreshold: settings.detectionThreshold, acceptData: false },
        {
          role: 'sender',
          name: file.name,
          mime: file.type,
          bytes,
          preference: v3.preference,
          compression: settings.compression,
          maxFileSize: limit,
          amplitude: settings.amplitude,
          turnaroundMs: v3.turnaroundMs,
          fixed: v3FixedConfig(v3.manual),
          adaptive: v3.adaptive,
          experimental256: v3.experimental256,
          probe: v3.probe,
          strategy: v3.strategy,
          timing: v3.timing,
          cache,
        },
      );
      setRunning(true);
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const cmd = (c: 'pause' | 'resume' | 'cancel') => micRef.current?.sessionCommand(c);

  const makeBench = () => {
    const bytes = benchPayload(benchKind, benchSize, benchSeed);
    pick(new File([bytes.buffer as ArrayBuffer], benchName(benchKind, benchSize, benchSeed), { type: benchKind === 'text' ? 'text/plain' : 'application/octet-stream' }));
  };

  const pi = sess?.planInfo ?? null;
  const overhead = s && s.elapsedMs > 0 ? 1 - s.dataTxMs / s.elapsedMs : null;

  return (
    <section className="panel">
      <h2>Send</h2>
      {env.problems.map((p) => (
        <Notice kind="error" key={p}>
          {p}
        </Notice>
      ))}

      <div
        className={`dropzone${dragOver ? ' over' : ''}`}
        onDragOver={(e) => {
          e.preventDefault();
          setDragOver(true);
        }}
        onDragLeave={() => setDragOver(false)}
        onDrop={(e) => {
          e.preventDefault();
          setDragOver(false);
          if (!running) pick(e.dataTransfer.files[0]);
        }}
        onClick={() => !running && inputRef.current?.click()}
      >
        <input ref={inputRef} type="file" hidden onChange={(e) => pick(e.target.files?.[0])} />
        {file ? (
          <span>
            <strong>{file.name}</strong> ({formatBytes(file.size)}) — click or drop to choose another file
          </span>
        ) : (
          <span>Drop any file here, or click to choose</span>
        )}
      </div>

      <div className="row wrap">
        <PreferenceSlider value={v3.preference} disabled={running} onChange={(v) => setV3('preference', v)} />
        <div className="buttons">
          <button className="primary" disabled={!file || running || !env.getUserMedia} onClick={start}>
            Start transfer
          </button>
          {s?.state === 'paused' || s?.state === 'interrupted' ? (
            <button onClick={() => cmd('resume')}>Resume</button>
          ) : (
            <button disabled={!running || done} onClick={() => cmd('pause')}>
              Pause
            </button>
          )}
          <button disabled={!running || done} onClick={() => cmd('cancel')}>
            Cancel
          </button>
        </div>
      </div>
      <p className="small muted">
        Put the other device in <em>Receive</em> and press <em>Start listening</em> first. Both devices use their speaker and microphone: this
        device sends the file and listens for the receiver's acoustic feedback, so it will ask for microphone access.
      </p>
      {error && <Notice kind="error">{error}</Notice>}

      {s && (
        <>
          <Notice kind={s.state === 'complete' ? 'ok' : s.state === 'failed' ? 'error' : s.state === 'interrupted' ? 'warn' : 'info'}>
            <strong>{s.statusText}</strong>
          </Notice>
          <Progress value={s.packetCount ? s.acked / s.packetCount : 0} label={`${s.acked} / ${s.packetCount} packets confirmed by the receiver`} />
          <div className="stats">
            {pi && <Stat label="File">{pi.name}</Stat>}
            {pi && <Stat label="Original size">{formatBytes(pi.originalSize)}</Stat>}
            {pi && pi.compression ? <Stat label="Sent as (compressed)">{formatBytes(pi.payloadSize)}</Stat> : null}
            <Stat label="Confirmed speed" title="Receiver-confirmed payload bits per second of elapsed session time (includes connection, calibration, feedback and retransmissions)">
              {fmtRate(s.ackedGoodputBps)}
            </Stat>
            <Stat label="Elapsed">{formatDuration(s.elapsedMs / 1000)}</Stat>
            <Stat label="Estimated remaining">{s.etaMs !== null ? formatDuration(s.etaMs / 1000) : '—'}</Stat>
            <Stat label="Receiver confirmation">{s.receiverConfirmed ? 'yes — SHA-256 verified by the receiver' : 'not yet'}</Stat>
          </div>
        </>
      )}

      <details className="diagnostics">
        <summary>Advanced: transfer engine controls and diagnostics</summary>
        <div className="grid2 experimental">
          <label>
            Physical layer
            <select value={v3.manual} disabled={running} onChange={(e) => setV3('manual', e.target.value as V3Settings['manual'])}>
              <option value="adaptive">V3 adaptive OFDM (automatic selection, default)</option>
              <option value="v2-qpsk">Fixed: V2 OFDM-QPSK rate ½</option>
              <option value="v2-16qam">Fixed: V2 OFDM-16QAM rate ½</option>
              <option value="v1-standard">Fixed: legacy V1 MFSK Standard</option>
              <option value="v1-robust">Fixed: legacy V1 MFSK Robust</option>
            </select>
          </label>
          <label>
            Adaptation during transfer
            <select value={v3.adaptive ? 'on' : 'off'} disabled={running} onChange={(e) => setV3('adaptive', e.target.value === 'on')}>
              <option value="on">On</option>
              <option value="off">Off (keep the initial configuration)</option>
            </select>
          </label>
          <label>
            Calibration probe
            <select value={v3.probe} disabled={running} onChange={(e) => setV3('probe', e.target.value as V3Settings['probe'])}>
              <option value="auto">Auto (only when the file is large enough)</option>
              <option value="always">Always</option>
              <option value="never">Never</option>
            </select>
          </label>
          <label>
            256-QAM (experimental)
            <select value={v3.experimental256 ? 'on' : 'off'} disabled={running} onChange={(e) => setV3('experimental256', e.target.value === 'on')}>
              <option value="off">Off</option>
              <option value="on">Allow</option>
            </select>
          </label>
          <label>
            Turnaround delay (ms)
            <input type="number" min={50} max={2000} value={v3.turnaroundMs} disabled={running} onChange={(e) => setV3('turnaroundMs', Number(e.target.value) || 250)} />
          </label>
          <label>
            Transfer strategy (V3.1)
            <select value={v3.strategy} disabled={running} onChange={(e) => setV3('strategy', e.target.value as V3Settings['strategy'])}>
              <option value="auto">Automatic selection (default)</option>
              <option value="fast">Fast path: no handshake, one window</option>
              <option value="light">Lightweight adaptive: calibrate from the first window</option>
              <option value="full">Full adaptive: handshake + calibration probe</option>
            </select>
          </label>
          <label>
            Protocol timing
            <select value={v3.timing} disabled={running} onChange={(e) => setV3('timing', e.target.value as V3Settings['timing'])}>
              <option value="v3.2">V3.2 (default)</option>
              <option value="v3.1">V3.1 as released (for comparison; set on both devices)</option>
              <option value="v3.0">V3.0 original (for comparison; set on both devices)</option>
            </select>
          </label>
          <label>
            Reuse last confirmed configuration
            <select value={v3.reuseLink ? 'on' : 'off'} disabled={running} onChange={(e) => setV3('reuseLink', e.target.value === 'on')}>
              <option value="on">On (within 15 minutes)</option>
              <option value="off">Off</option>
            </select>
          </label>
        </div>

        <details className="bench-gen">
          <summary className="small">Benchmark: generate a test payload</summary>
          <div className="row wrap">
            <label>
              Type
              <select value={benchKind} onChange={(e) => setBenchKind(e.target.value as BenchPayloadKind)}>
                <option value="random">Random (incompressible — for modem comparisons)</option>
                <option value="text">Compressible text</option>
                <option value="zeros">All zeros</option>
              </select>
            </label>
            <label>
              Size
              <select value={benchSize} onChange={(e) => setBenchSize(Number(e.target.value))}>
                {BENCH_SIZES.map((x) => (
                  <option key={x} value={x}>
                    {formatBytes(x)}
                  </option>
                ))}
              </select>
            </label>
            <label>
              Seed
              <input type="number" value={benchSeed} onChange={(e) => setBenchSeed(Number(e.target.value) || 0)} style={{ width: '6em' }} />
            </label>
            <button disabled={running} onClick={makeBench}>
              Use test payload
            </button>
          </div>
        </details>

        {s && (
          <>
            <div className="stats">
              <Stat label="Session state">{s.state}</Stat>
              <Stat label="Strategy" title={s.strategyReason}>
                {s.strategy ?? '—'}
                {s.escalated ? ' (escalated)' : ''}
              </Stat>
              <Stat label="Start-up (click → first sound)" title="Microphone, audio worklet, decoder worker and file preparation">
                {startupMs !== null ? `${(startupMs / 1000).toFixed(2)} s` : '—'}
              </Stat>
              <Stat label="File preparation (hash, compression)">{pi ? `${(pi.prepMs / 1000).toFixed(3)} s` : '—'}</Stat>
              <Stat label="Current configuration">{s.config?.label ?? '—'}</Stat>
              <Stat label="Configuration epoch">{s.config?.epoch ?? '—'}</Stat>
              <Stat label="Expected rate after coding">{fmtRate(s.config?.infoRate)}</Stat>
              <Stat label="Control link">{s.controlLink}</Stat>
              <Stat label="Connection + calibration">{s.setupMs !== null ? `${(s.setupMs / 1000).toFixed(2)} s` : '—'}</Stat>
              <Stat label="Data air time / control air time">
                {(s.dataTxMs / 1000).toFixed(1)} s / {(s.controlTxMs / 1000).toFixed(1)} s
              </Stat>
              <Stat label="Non-data time (setup, feedback, turnaround)" title="1 − data air time ÷ elapsed">
                {overhead !== null ? `${(overhead * 100).toFixed(0)}%` : '—'}
              </Stat>
              <Stat label="Windows / frames sent">
                {s.windows} / {s.framesSent}
              </Stat>
              <Stat label="Retransmitted frames">{s.retransmittedFrames}</Stat>
              <Stat label="Time breakdown" title="Sender's own air time by kind; 'waiting' = turnarounds, receiver replies, decoding, timeouts">
                handshake {(s.timing.handshakeTxMs / 1000).toFixed(2)} s (probe {(s.timing.probeTxMs / 1000).toFixed(2)}) · data {(s.timing.dataTxMs / 1000).toFixed(2)} s (retx {(s.timing.retxTxMs / 1000).toFixed(2)}) · control {(s.timing.controlTxMs / 1000).toFixed(2)} s · waiting {(s.timing.waitMs / 1000).toFixed(2)} s
              </Stat>
              <Stat label="Feedback timeouts">{s.timeouts}</Stat>
              {s.lastLink && (
                <Stat label="Last receiver measurement">
                  {(s.lastLink.loHz / 1000).toFixed(1)}–{(s.lastLink.hiHz / 1000).toFixed(1)} kHz, SNR {s.lastLink.snrDb} dB, clock {s.lastLink.clockPpm} ppm
                </Stat>
              )}
            </div>
            {s.lastLink && (
              <div className="tonebars" title="Per-group quality reported by the receiver (dB, 0–30)">
                {s.lastLink.groupDb.map((d, i) => (
                  <div key={i} className="tonebar">
                    <div className="tonebar-fill" style={{ height: `${(d / 30) * 100}%` }} />
                    <span>{d}</span>
                  </div>
                ))}
              </div>
            )}
            {s.strategyReason && <p className="small muted">Strategy decision: {s.strategyReason}</p>}
            <h3>Adaptation decisions</h3>
            <div className="log">
              {s.adaptations.length === 0 ? <div className="muted">none yet</div> : s.adaptations.map((a, i) => <div key={i}>[epoch {a.epoch}] {a.message}</div>)}
            </div>
            <Timeline events={s.timeline} side="sender" filePrefix="afx" />
            <h3>Session log</h3>
            <div className="log">
              {s.log.map((l, i) => (
                <div key={i}>
                  <span className="log-t">{((l.t - (s.startedAt ?? l.t)) / 1000).toFixed(1)}s</span> {l.message}
                </div>
              ))}
            </div>
          </>
        )}
        <BenchmarkLog title="Session results (every run, including failures)" rows={records} columns={RUN_COLUMNS} onClear={() => setRecords([])} filePrefix="afx-v3-sender-runs" />
      </details>
    </section>
  );
}
