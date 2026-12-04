import { useEffect, useMemo, useRef, useState } from 'react';
import { AcousticPlayer, type PlaybackProgress } from '../audio/player';
import { encodeWav } from '../audio/wav';
import { analyzeWaveform, type WaveformAnalysis } from '../modem/quiet/spectrum';
import { bandEdges, infoBitrate, rawBitrate } from '../modem/quiet6/params';
import { Q6Plan, renderQ6, renderQ6ToSamples } from '../modem/quiet6/plan';
import { maxFileSize, q7SendDecision, quietAmplitude, QUIET_MAX_AMPLITUDE, type AppSettings } from '../settings';
import { PreferenceSlider } from './PreferenceSlider';
import { benchName, benchPayload } from '../utils/benchmark';
import { formatBytes, formatDuration, parseRanges, toHex } from '../utils/bytes';
import { AnalysisStats, QUIET_DESCRIPTION, QuietSafetyNote, SpectrumChart } from './QuietCommon';
import { Notice, Progress, Stat } from './ui';

type Status = 'idle' | 'playing' | 'finished' | 'stopped';

/**
 * Direct quiet sender (V7 Workflow A): the unchanged V6 transmission. The V7 strategy
 * controller picks the V6 profile from the preference slider and the file size (a pure
 * function, no acoustic exchange); nothing is added before or after the V6 bursts.
 */
export function QuietSendV6({ settings, onSettings, onBusy }: { settings: AppSettings; onSettings: (s: AppSettings) => void; onBusy: (b: boolean) => void }) {
  const [file, setFile] = useState<File | null>(null);
  const [plan, setPlan] = useState<Q6Plan | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState<Status>('idle');
  const [progress, setProgress] = useState<PlaybackProgress | null>(null);
  const [passes, setPasses] = useState(0);
  const [selection, setSelection] = useState('');
  const playerRef = useRef<AcousticPlayer | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  const resolved = q7SendDecision(settings, file?.size ?? 0);
  const decision = resolved.decision;
  const profile = resolved.ok ? decision.profile : null;
  const amplitude = quietAmplitude(settings);
  const limit = maxFileSize(settings);
  const busy = status === 'playing';

  useEffect(() => {
    let cancelled = false;
    setPlan(null);
    setPasses(0);
    if (!file || !profile) return;
    setError(null);
    (async () => {
      try {
        if (file.size > limit) throw new Error(`File is ${formatBytes(file.size)}; the limit is ${formatBytes(limit)}.`);
        const bytes = new Uint8Array(await file.arrayBuffer());
        const p = await Q6Plan.create({ name: file.name, mime: file.type, bytes }, { profile, maxFileSize: limit, compression: settings.compression });
        if (!cancelled) setPlan(p);
      } catch (e) {
        if (!cancelled) setError((e as Error).message);
      }
    })();
    return () => { cancelled = true; };
  }, [file, profile?.key, limit, settings.compression]);

  useEffect(() => () => playerRef.current?.stop(), []);
  useEffect(() => onBusy(busy), [busy, onBusy]);

  const full = useMemo(() => plan?.bursts() ?? [], [plan]);
  const estimate = useMemo(() => {
    if (!plan) return null;
    const seconds = plan.airtime(full);
    return { seconds, bursts: full.length, payloadBps: (plan.info.originalSize * 8) / seconds };
  }, [plan, full]);
  const analysis: WaveformAnalysis | null = useMemo(() => {
    if (!plan) return null;
    const e = bandEdges(plan.profile.band);
    return analyzeWaveform(renderQ6ToSamples(plan, full.slice(0, 6), 48000, amplitude), 48000, { loHz: e.lo, hiHz: e.hi });
  }, [plan, full, amplitude]);

  const pick = (f: File | null | undefined) => {
    if (!f) return;
    setFile(f);
    setStatus('idle');
    setProgress(null);
  };

  const play = async (packets?: number[]) => {
    if (!plan) return;
    setError(null);
    setStatus('playing');
    const bursts = plan.bursts(packets);
    try {
      await (playerRef.current ??= new AcousticPlayer()).playStream({
        prepare: (sr) => {
          const r = q7SendDecision(settings, plan.info.originalSize, sr);
          if (!r.ok) throw new Error(`${r.errors.join('; ')}. Choose another V6 profile — Quiet Mode never switches band or to audible transmission on its own.`);
          return { units: renderQ6(plan, bursts, sr, amplitude), duration: plan.airtime(bursts), total: bursts.length };
        },
        onProgress: setProgress,
        onEnded: () => { setStatus('finished'); setPasses((n) => n + 1); },
      });
    } catch (e) {
      setStatus('idle');
      setError((e as Error).message);
    }
  };
  const stop = () => { playerRef.current?.stop(); setStatus('stopped'); };
  const playSelection = () => {
    if (!plan) return;
    const packets = parseRanges(selection, plan.packetCount);
    if (!packets.length) return setError('No valid packet numbers in the selection.');
    void play(packets);
  };
  const doExport = () => {
    if (!plan) return;
    const wav = encodeWav(renderQ6ToSamples(plan, full, 48000, amplitude), 48000);
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([wav.buffer as ArrayBuffer], { type: 'audio/wav' }));
    a.download = `${plan.info.name}.${plan.profile.key}.wav`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 10000);
  };

  const done = progress && status === 'playing' ? Math.min(1, progress.elapsed / Math.max(0.001, progress.duration)) : status === 'finished' ? 1 : 0;
  const e = profile ? bandEdges(profile.band) : null;

  return (
    <section className="panel">
      <h2>Send quietly</h2>
      <Notice kind="info">
        {QUIET_DESCRIPTION} Direct transfer: no discovery, connection or handshake — the receiver only needs to be listening. One-way: the
        sender cannot know whether the file arrived; the receiving device verifies the SHA-256 (for a confirmed delivery, use Nearby devices).
      </Notice>
      <PreferenceSlider value={settings.v3.preference} disabled={busy} onChange={(v) => onSettings({ ...settings, v3: { ...settings.v3, preference: v } })} />
      <QuietSafetyNote />
      {!resolved.ok && <Notice kind="error">This V6 profile cannot be used: {resolved.errors.join('; ')}. Choose another one — Quiet Mode never switches to audible transmission on its own.</Notice>}
      {profile && e && (
        <p className="small">
          Profile: <strong>{profile.name}</strong> ({decision.reason}) · {(e.lo / 1000).toFixed(2)}–{(e.hi / 1000).toFixed(2)} kHz · data {rawBitrate(profile.band, profile.mode)} bit/s raw, {Math.round(infoBitrate(profile.band, profile.mode))} bit/s after coding
          {profile.experimental ? ' · experimental' : ''}
        </p>
      )}

      <div className="buttons">
        <button disabled={busy} onClick={() => inputRef.current?.click()}>Choose file…</button>
        <button disabled={busy} onClick={() => pick(new File([benchPayload('text', 50, 1).buffer as ArrayBuffer], benchName('text', 50, 1), { type: 'text/plain' }))} title="The same 50-byte file as the V3.2 physical test procedure">
          Use the 50-byte test file
        </button>
        <input ref={inputRef} type="file" hidden onChange={(ev) => pick(ev.target.files?.[0])} />
      </div>
      {file && <p>File: <strong>{file.name}</strong> ({formatBytes(file.size)})</p>}
      {plan && <p className="small muted">SHA-256 <code className="hash">{toHex(plan.info.sha256)}</code> · {plan.single ? 'one burst (file description and data together)' : `${plan.packetCount} packets of ≤ ${plan.info.packetSize} B`}{plan.info.compressed ? ` · compressed to ${formatBytes(plan.info.payloadSize)}` : ''}</p>}

      <label className="volume">
        Volume (digital level {amplitude.toFixed(2)} of max {QUIET_MAX_AMPLITUDE}; set your device volume to a normal level)
        <input type="range" min={0.02} max={QUIET_MAX_AMPLITUDE} step={0.01} value={amplitude} disabled={busy} onChange={(ev) => onSettings({ ...settings, v5: { ...settings.v5, amplitude: Number(ev.target.value) } })} />
      </label>

      <div className="buttons">
        <button className="primary" disabled={!plan || busy || !resolved.ok} onClick={() => play()}>{passes ? 'Send again (whole file)' : 'Start quiet transmission'}</button>
        <button disabled={status !== 'playing'} onClick={stop}>Stop</button>
        <button disabled={!plan || busy} onClick={doExport}>Export WAV</button>
      </div>

      {estimate && (
        <div className="stats">
          <Stat label="Estimated duration">{formatDuration(estimate.seconds)}</Stat>
          <Stat label="Bursts">{estimate.bursts}</Stat>
          <Stat label="Payload rate (estimate)">{estimate.payloadBps.toFixed(0)} bit/s</Stat>
          <Stat label="Modem">V6 (OFDM, {profile?.mode.label})</Stat>
        </div>
      )}
      {(status === 'playing' || status === 'finished' || status === 'stopped') && progress && (
        <>
          <Progress value={done} label={status === 'playing' ? `Playing burst ${Math.max(0, progress.index) + 1} / ${progress.total} — ${formatDuration(progress.elapsed)} of ${formatDuration(progress.duration)}` : status === 'finished' ? 'Playback finished' : 'Stopped'} />
          <p className="small muted">Output {progress.sampleRate} Hz (synthesised directly at this rate) · measured peak {progress.peak.toFixed(3)} · RMS {progress.rms.toFixed(3)} (digital)</p>
        </>
      )}
      {status === 'finished' && (
        <Notice kind="ok">
          Playback finished (this is <strong>not</strong> a delivery confirmation). If the receiver reports missing packets, enter them below and send
          only those; if it detected nothing, send again quietly, move the slider to Reliability (V6 Robust), try V6 Compatibility or the Original V5 modem
          (Advanced engineering settings → Quiet modem), move the devices closer, or — only if you choose to — turn Quiet transmission off to use the audible modes.
        </Notice>
      )}
      {status === 'stopped' && <Notice kind="warn">Transmission stopped.</Notice>}
      {plan && !plan.single && (
        <div className="buttons">
          <label className="inline">Send only packets <input placeholder="e.g. 3-5, 9" value={selection} disabled={busy} onChange={(ev) => setSelection(ev.target.value)} /></label>
          <button disabled={busy || !selection.trim()} onClick={playSelection}>Send selected packets</button>
        </div>
      )}
      {error && <Notice kind="error">{error}</Notice>}

      {analysis && e && (
        <details>
          <summary>Transmission diagnostics (digital waveform analysis)</summary>
          <p className="small muted">
            Analysis of the samples sent to the speaker (first {Math.min(6, full.length)} bursts at 48 kHz). V6 is a multicarrier signal: its peak-to-average
            ratio is higher than V5&apos;s, so the same volume setting carries less power. A clean digital waveform does not guarantee clean sound.
          </p>
          <SpectrumChart analysis={analysis} loHz={e.lo} hiHz={e.hi} title="Spectrum of the generated transmission" />
          <AnalysisStats a={analysis} />
        </details>
      )}
    </section>
  );
}
