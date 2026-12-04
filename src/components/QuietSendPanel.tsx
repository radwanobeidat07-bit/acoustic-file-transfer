import { useEffect, useMemo, useRef, useState } from 'react';
import { AcousticPlayer, exportWav, type PlaybackProgress } from '../audio/player';
import { audioSession } from '../audio/audioSession';
import { createAudioContext } from '../audio/environment';
import { createTransmitter } from '../modem/transmitter';
import { QUIET_BANDS, quietRates, getQuietPreset } from '../modem/quiet/profiles';
import { analyzeWaveform, type WaveformAnalysis } from '../modem/quiet/spectrum';
import { renderTestTones, testSequenceSeconds } from '../modem/quiet/testTones';
import { maxFileSize, quietAmplitude, quietRenderOptions, quietSendProfile, QUIET_MAX_AMPLITUDE, type AppSettings } from '../settings';
import { renderTransmission, transmissionSampleCount } from '../transfer/render';
import { TransmissionPlan, type PlannedFrame } from '../transfer/sender';
import { benchName, benchPayload } from '../utils/benchmark';
import { formatBytes, formatDuration, parseRanges, toHex } from '../utils/bytes';
import { AnalysisStats, QUIET_DESCRIPTION, QuietSafetyNote, SpectrumChart, supportedTestTones } from './QuietCommon';
import { QuietSendV6 } from './QuietSendV6';
import { Notice, Progress, Stat } from './ui';

type Status = 'idle' | 'playing' | 'finished' | 'stopped';

/** Seconds of the transmission analysed for the spectrum display (bounded work). */
const ANALYSIS_SECONDS = 20;

/** Quiet sender: V6 by default; the original V5 modem when selected in the quiet settings. */
export function QuietSendPanel(props: { settings: AppSettings; onSettings: (s: AppSettings) => void; onBusy: (b: boolean) => void }) {
  return props.settings.v6.modem === 'v6' ? <QuietSendV6 {...props} /> : <QuietSendPanelV5 {...props} />;
}

function QuietSendPanelV5({ settings, onSettings, onBusy }: { settings: AppSettings; onSettings: (s: AppSettings) => void; onBusy: (b: boolean) => void }) {
  const [file, setFile] = useState<File | null>(null);
  const [plan, setPlan] = useState<TransmissionPlan | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState<Status>('idle');
  const [progress, setProgress] = useState<PlaybackProgress | null>(null);
  const [passes, setPasses] = useState(0);
  const [selection, setSelection] = useState('');
  const [exporting, setExporting] = useState(false);
  const [toneState, setToneState] = useState<string | null>(null);
  const playerRef = useRef<AcousticPlayer | null>(null);
  const toneCtx = useRef<AudioContext | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  const resolved = quietSendProfile(settings);
  const profile = resolved.ok ? resolved.profile : null;
  const config = resolved.ok ? resolved.config : null;
  const amplitude = quietAmplitude(settings);
  const render = config ? quietRenderOptions(config, amplitude) : null;
  const limit = maxFileSize(settings);
  const busy = status === 'playing' || toneState !== null;

  useEffect(() => {
    let cancelled = false;
    setPlan(null);
    setPasses(0);
    if (!file || !profile || !config) return;
    setError(null);
    (async () => {
      try {
        if (file.size > limit) throw new Error(`File is ${formatBytes(file.size)}; the limit is ${formatBytes(limit)}.`);
        const bytes = new Uint8Array(await file.arrayBuffer());
        // Compression stays as configured: it shortens real files, but benchmarks use random data (no inflation).
        const p = await TransmissionPlan.create(
          { name: file.name, mime: file.type, bytes },
          { profile, packetSize: config.packetSize, metaInterval: settings.v5.metaInterval, maxFileSize: limit, compression: settings.compression },
        );
        if (!cancelled) setPlan(p);
      } catch (e) {
        if (!cancelled) setError((e as Error).message);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [file, JSON.stringify(profile), JSON.stringify(config), settings.v5.metaInterval, limit, settings.compression]);

  useEffect(() => () => { playerRef.current?.stop(); void toneCtx.current?.close(); }, []);
  useEffect(() => onBusy(busy), [busy, onBusy]);

  const fullSequence = useMemo(() => plan?.sequence() ?? [], [plan]);
  const estimate = useMemo(() => {
    if (!plan || !render) return null;
    const tx = createTransmitter(plan.options.profile, 48000, amplitude);
    const seconds = transmissionSampleCount(plan, fullSequence, tx, render) / tx.sampleRate;
    return { seconds, raw: tx.rawBitrate, frames: fullSequence.length, payloadBps: (plan.meta.fileSize * 8) / seconds };
  }, [plan, fullSequence, amplitude, JSON.stringify(render)]);

  // Digital analysis of the first ANALYSIS_SECONDS of what will be sent to the speaker.
  const analysis: WaveformAnalysis | null = useMemo(() => {
    if (!plan || !render || !config) return null;
    const tx = createTransmitter(plan.options.profile, 48000, amplitude);
    const parts: Float32Array[] = [];
    let n = 0;
    for (const c of renderTransmission(plan, fullSequence, tx, render)) {
      parts.push(c.samples);
      n += c.samples.length;
      if (n > ANALYSIS_SECONDS * 48000) break;
    }
    const all = new Float32Array(n);
    let o = 0;
    for (const p of parts) { all.set(p, o); o += p.length; }
    return analyzeWaveform(all, 48000, { loHz: config.loHz, hiHz: config.hiHz });
  }, [plan, fullSequence, amplitude, JSON.stringify(render), JSON.stringify(config)]);

  const pick = (f: File | null | undefined) => {
    if (!f) return;
    setFile(f);
    setStatus('idle');
    setProgress(null);
  };

  const play = async (sequence: PlannedFrame[]) => {
    if (!plan || !render) return;
    setError(null);
    setStatus('playing');
    const player = (playerRef.current ??= new AcousticPlayer());
    try {
      await player.play({
        plan,
        sequence,
        amplitude,
        render,
        onProgress: setProgress,
        onEnded: () => {
          setStatus('finished');
          setPasses((n) => n + 1);
        },
      });
    } catch (e) {
      setStatus('idle');
      setError((e as Error).message);
    }
  };

  const stop = () => {
    playerRef.current?.stop();
    setStatus('stopped');
  };

  const playSelection = () => {
    if (!plan) return;
    const packets = parseRanges(selection, plan.meta.packetCount);
    if (!packets.length) return setError('No valid packet numbers in the selection.');
    void play(plan.sequence(packets));
  };

  const doExport = async () => {
    if (!plan || !render) return;
    setExporting(true);
    try {
      const blob = await exportWav(plan, fullSequence, amplitude, render);
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = `${plan.meta.name}.quiet-${(resolved.ok ? resolved.config.loHz / 1000 : 0).toFixed(1)}k.wav`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 10000);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setExporting(false);
    }
  };

  // Frequency compatibility test: bounded sequence of tones at the output rate.
  const playTones = async () => {
    setError(null);
    try {
      const release = audioSession.acquire('playback', 'test tones');
      const ctx = (toneCtx.current ??= createAudioContext({ latencyHint: 'playback' }));
      await ctx.resume();
      const freqs = supportedTestTones(ctx.sampleRate);
      const samples = renderTestTones(freqs, ctx.sampleRate, amplitude);
      const buf = ctx.createBuffer(1, samples.length, ctx.sampleRate);
      buf.getChannelData(0).set(samples);
      const src = ctx.createBufferSource();
      src.buffer = buf;
      src.connect(ctx.destination);
      src.onended = () => { setToneState(null); release(); };
      src.start();
      setToneState(`Playing ${freqs.length} test tones (${freqs.map((f) => (f / 1000).toFixed(1)).join(', ')} kHz) at ${ctx.sampleRate} Hz output, ${testSequenceSeconds(freqs.length).toFixed(1)} s`);
      (toneCtx.current as AudioContext & { _src?: AudioBufferSourceNode })._src = src;
    } catch (e) {
      setToneState(null);
      setError((e as Error).message);
    }
  };
  const stopTones = () => {
    try { (toneCtx.current as (AudioContext & { _src?: AudioBufferSourceNode }) | null)?._src?.stop(); } catch { /* already ended */ }
    setToneState(null);
  };

  const band = config ? QUIET_BANDS.find((b) => config.loHz >= b.loHz - 1 && config.hiHz <= b.hiHz + 1) : undefined;
  const preset = getQuietPreset(settings.v5.preset);
  const done = progress && status === 'playing' ? Math.min(1, progress.elapsed / Math.max(0.001, progress.duration)) : status === 'finished' ? 1 : 0;

  return (
    <section className="panel">
      <h2>Send quietly</h2>
      <Notice kind="info">
        {QUIET_DESCRIPTION} One-way: the sender cannot know whether the file arrived — check the receiving device, which verifies the SHA-256. The
        Speed–Automatic–Reliability slider does <strong>not</strong> control Quiet Mode; the quiet profile is chosen under{' '}
        <em>Advanced engineering settings → Quiet modem</em>.
      </Notice>
      <QuietSafetyNote />
      {!resolved.ok && <Notice kind="error">Quiet profile is invalid: {resolved.errors.join('; ')}. Choose another quiet profile — Quiet Mode never switches to audible transmission on its own.</Notice>}
      {config && (
        <p className="small">
          Profile: <strong>{resolved.ok ? resolved.label : ''}</strong>
          {band ? ` · ${band.note}` : ''} · raw {quietRates(config).raw} bit/s{preset ? '' : ' · custom'}
        </p>
      )}

      <div className="buttons">
        <button disabled={busy} onClick={() => inputRef.current?.click()}>Choose file…</button>
        <button disabled={busy} onClick={() => pick(new File([benchPayload('text', 50, 1).buffer as ArrayBuffer], benchName('text', 50, 1), { type: 'text/plain' }))} title="The same 50-byte file as the V3.2 physical test procedure">
          Use the 50-byte test file
        </button>
        <input ref={inputRef} type="file" hidden onChange={(e) => pick(e.target.files?.[0])} />
      </div>
      {file && <p>File: <strong>{file.name}</strong> ({formatBytes(file.size)})</p>}
      {plan && <p className="small muted">SHA-256 <code className="hash">{toHex(plan.meta.sha256)}</code> · {plan.meta.packetCount} packets of ≤ {plan.meta.packetSize} B{plan.meta.compression ? ` · compressed to ${formatBytes(plan.meta.fileSize)}` : ''}</p>}

      <label className="volume">
        Volume (digital level {amplitude.toFixed(2)} of max {QUIET_MAX_AMPLITUDE}; set your device volume to a normal level)
        <input type="range" min={0.02} max={QUIET_MAX_AMPLITUDE} step={0.01} value={amplitude} disabled={busy} onChange={(e) => onSettings({ ...settings, v5: { ...settings.v5, amplitude: Number(e.target.value) } })} />
      </label>

      <div className="buttons">
        <button className="primary" disabled={!plan || busy || !resolved.ok} onClick={() => play(fullSequence)}>
          {passes ? 'Send again (whole file)' : 'Start quiet transmission'}
        </button>
        <button disabled={status !== 'playing'} onClick={stop}>Stop</button>
        <button disabled={!plan || busy || exporting} onClick={doExport}>{exporting ? 'Exporting…' : 'Export WAV'}</button>
      </div>

      {estimate && (
        <div className="stats">
          <Stat label="Estimated duration">{formatDuration(estimate.seconds)}</Stat>
          <Stat label="Frames">{estimate.frames}</Stat>
          <Stat label="Raw bitrate">{estimate.raw} bit/s</Stat>
          <Stat label="Payload rate (estimate)">{estimate.payloadBps.toFixed(0)} bit/s</Stat>
        </div>
      )}
      {(status === 'playing' || status === 'finished' || status === 'stopped') && progress && (
        <>
          <Progress value={done} label={status === 'playing' ? `Playing ${Math.max(0, progress.index) + 1} / ${progress.total} — ${formatDuration(progress.elapsed)} of ${formatDuration(progress.duration)}` : status === 'finished' ? 'Playback finished' : 'Stopped'} />
          <p className="small muted">Output {progress.sampleRate} Hz · measured peak {progress.peak.toFixed(3)} · RMS {progress.rms.toFixed(3)} (digital)</p>
        </>
      )}
      {status === 'finished' && (
        <Notice kind="ok">
          Playback finished (this is <strong>not</strong> a delivery confirmation). If the receiver reports missing packets, enter them below and
          send only those; if it detected nothing, try another quiet profile, move the devices closer, or turn Quiet transmission off to use the
          audible modes.
        </Notice>
      )}
      {status === 'stopped' && <Notice kind="warn">Transmission stopped.</Notice>}
      {plan && (
        <div className="buttons">
          <label className="inline">
            Send only packets <input placeholder="e.g. 3-5, 9" value={selection} disabled={busy} onChange={(e) => setSelection(e.target.value)} />
          </label>
          <button disabled={busy || !selection.trim()} onClick={playSelection}>Send selected packets</button>
        </div>
      )}
      {error && <Notice kind="error">{error}</Notice>}

      <details>
        <summary>Frequency compatibility test (optional)</summary>
        <p className="small">
          Plays short tones at 17.5–21 kHz (frequencies above the output&apos;s Nyquist limit minus 1 kHz are skipped). On the other device, open{' '}
          <em>Receive</em> with Quiet transmission on, press <em>Start listening</em>, then <em>Reset test results</em>; it shows which tones it
          detected and their SNR. The reverse direction can differ: test both ways.
        </p>
        <div className="buttons">
          <button disabled={busy} onClick={playTones}>Play test tones</button>
          <button disabled={!toneState} onClick={stopTones}>Stop</button>
        </div>
        {toneState && <p className="small">{toneState}</p>}
      </details>

      {analysis && config && (
        <details>
          <summary>Transmission diagnostics (digital waveform analysis)</summary>
          <p className="small muted">
            Analysis of the samples sent to the speaker (first {Math.min(ANALYSIS_SECONDS, analysis.seconds).toFixed(1)} s at 48 kHz). A clean digital
            waveform does not guarantee clean sound: speakers can create audible distortion products, which only a recording can reveal.
          </p>
          <SpectrumChart analysis={analysis} loHz={config.loHz} hiHz={config.hiHz} title="Spectrum of the generated transmission" />
          <AnalysisStats a={analysis} />
        </details>
      )}
    </section>
  );
}
