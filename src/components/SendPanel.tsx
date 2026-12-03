import { useEffect, useMemo, useRef, useState } from 'react';
import { AcousticPlayer, exportTransmitter, exportWav, type PlaybackProgress } from '../audio/player';
import { modulationLabel, profileGeneration } from '../modem/profiles';
import { APP_VERSION_LABEL } from '../version';
import { maxFileSize, metaIntervalFor, packetSizeFor, renderOptions, resolveProfile, type AppSettings } from '../settings';
import { transmissionSampleCount } from '../transfer/render';
import { TransmissionPlan, type PlannedFrame } from '../transfer/sender';
import { BENCH_SIZES, BENCH_STORAGE, benchName, benchPayload, loadRecords, saveRecords, type BenchPayloadKind, type BenchRecord } from '../utils/benchmark';
import { formatBytes, formatDuration, parseRanges, toHex } from '../utils/bytes';
import { compressionName } from '../utils/compression';
import { BenchmarkLog } from './BenchmarkLog';
import { Notice, Progress, Stat } from './ui';

type Status = 'idle' | 'preparing' | 'playing' | 'finished' | 'stopped';

const fmtRate = (b: number) => (b >= 1000 ? `${(b / 1000).toFixed(2)} kbit/s` : `${b.toFixed(0)} bit/s`);
const SEND_COLUMNS = ['time', 'appVersion', 'generation', 'profile', 'modulation', 'file', 'originalBytes', 'payloadBytes', 'compression', 'rawBitrate', 'playbackSec', 'payloadGoodputBps', 'originalGoodputBps', 'prepareMs', 'pass', 'completed'];

export function SendPanel({ settings, onBusy }: { settings: AppSettings; onBusy: (b: boolean) => void }) {
  const [file, setFile] = useState<File | null>(null);
  const [plan, setPlan] = useState<TransmissionPlan | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState<Status>('idle');
  const [progress, setProgress] = useState<PlaybackProgress | null>(null);
  const [passes, setPasses] = useState(0);
  const [selection, setSelection] = useState('');
  const [exporting, setExporting] = useState<number | null>(null);
  const [dragOver, setDragOver] = useState(false);
  const [benchKind, setBenchKind] = useState<BenchPayloadKind>('random');
  const [benchSize, setBenchSize] = useState(1024);
  const [benchSeed, setBenchSeed] = useState(1);
  const [records, setRecords] = useState<BenchRecord[]>(() => loadRecords(BENCH_STORAGE.send));
  const playerRef = useRef<AcousticPlayer | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  const resolved = resolveProfile(settings);
  const profile = resolved.ok ? resolved.profile : null;
  const limit = maxFileSize(settings);
  const packetSize = profile ? packetSizeFor(settings, profile) : 128;
  const metaInterval = profile ? metaIntervalFor(settings, profile) : 8;

  // (Re)build the plan when the file or packetisation settings change. Repeats of the
  // same plan reuse its transfer id so the receiver accumulates packets across passes.
  useEffect(() => {
    let cancelled = false;
    setPlan(null);
    setPasses(0);
    if (!file || !profile) return;
    setError(null);
    (async () => {
      try {
        if (file.size > limit) throw new Error(`File is ${formatBytes(file.size)}; the prototype limit is ${formatBytes(limit)} (see Link settings).`);
        const bytes = new Uint8Array(await file.arrayBuffer());
        const p = await TransmissionPlan.create(
          { name: file.name, mime: file.type, bytes },
          { profile, packetSize, metaInterval, maxFileSize: limit, compression: settings.compression },
        );
        if (!cancelled) setPlan(p);
      } catch (e) {
        if (!cancelled) setError((e as Error).message);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [file, JSON.stringify(profile), packetSize, metaInterval, limit, settings.compression]);

  useEffect(() => () => playerRef.current?.stop(), []);
  useEffect(() => onBusy(status === 'playing' || status === 'preparing'), [status, onBusy]);
  useEffect(() => saveRecords(BENCH_STORAGE.send, records), [records]);

  const fullSequence = useMemo(() => plan?.sequence() ?? [], [plan]);
  const estimate = useMemo(() => {
    if (!plan) return null;
    const tx = exportTransmitter(plan.options.profile, settings.amplitude);
    const seconds = transmissionSampleCount(plan, fullSequence, tx, renderOptions(settings)) / tx.sampleRate;
    return {
      seconds,
      raw: tx.rawBitrate,
      info: tx.infoBitrate,
      units: tx.units(plan, fullSequence).length,
      payloadGoodput: (plan.meta.fileSize * 8) / seconds,
      originalGoodput: (plan.meta.originalSize * 8) / seconds,
    };
  }, [plan, fullSequence, settings]);

  const pick = (f: File | undefined | null) => {
    if (!f) return;
    setFile(f);
    setStatus('idle');
    setProgress(null);
  };

  const makeBench = () => {
    const bytes = benchPayload(benchKind, benchSize, benchSeed);
    pick(new File([bytes.buffer as ArrayBuffer], benchName(benchKind, benchSize, benchSeed), { type: benchKind === 'text' ? 'text/plain' : 'application/octet-stream' }));
  };

  const play = async (sequence: PlannedFrame[], label: string) => {
    if (!plan || !estimate) return;
    setError(null);
    setStatus('preparing');
    const player = (playerRef.current ??= new AcousticPlayer());
    const started = performance.now();
    const pass = passes + 1;
    try {
      await player.play({
        plan,
        sequence,
        amplitude: settings.amplitude,
        render: renderOptions(settings),
        onProgress: setProgress,
        onEnded: () => {
          setStatus('finished');
          setPasses((n) => n + 1);
          const sec = (performance.now() - started) / 1000;
          setRecords((r) => [
            ...r,
            {
              time: new Date().toISOString(),
              appVersion: APP_VERSION_LABEL,
              generation: profileGeneration(plan.options.profile),
              profile: plan.options.profile.name,
              modulation: modulationLabel(plan.options.profile),
              file: plan.meta.name,
              originalBytes: plan.meta.originalSize,
              payloadBytes: plan.meta.fileSize,
              compression: compressionName(plan.meta.compression),
              rawBitrate: Math.round(estimate.raw),
              playbackSec: Number(sec.toFixed(2)),
              payloadGoodputBps: Math.round((plan.meta.fileSize * 8) / sec),
              originalGoodputBps: Math.round((plan.meta.originalSize * 8) / sec),
              prepareMs: Number(plan.prepareMs.toFixed(1)),
              pass: `${pass} (${label})`,
              completed: true,
            },
          ]);
        },
      });
      setStatus('playing');
    } catch (e) {
      setStatus('idle');
      setError(`Playback failed: ${(e as Error).message}`);
    }
  };

  const stop = () => {
    playerRef.current?.stop();
    setStatus('stopped');
  };

  const playSelection = () => {
    if (!plan) return;
    try {
      const packets = parseRanges(selection, plan.meta.packetCount);
      if (!packets.length) throw new Error('No packets selected.');
      void play(plan.sequence(packets), `selected ${packets.length}`);
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const doExport = async () => {
    if (!plan) return;
    setExporting(0);
    try {
      const blob = await exportWav(plan, fullSequence, settings.amplitude, renderOptions(settings), setExporting);
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `${plan.meta.name}.afx-${profileGeneration(plan.options.profile).toLowerCase()}-${plan.options.profile.kind}-${plan.transferId.toString(16)}.wav`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 10000);
    } catch (e) {
      setError(`WAV export failed: ${(e as Error).message}`);
    } finally {
      setExporting(null);
    }
  };

  const busy = status === 'playing' || status === 'preparing';
  const frameIdx = progress ? Math.min(progress.index, progress.total) : 0;

  return (
    <section className="panel">
      <h2>Send</h2>
      {!resolved.ok && <Notice kind="error">Custom profile is invalid: {resolved.errors.join('; ')}</Notice>}
      {profile && profile.kind === 'ofdm' && (
        <Notice kind="info">
          <span className="gen-badge gen-v2">V2</span> OFDM profiles are validated in simulation and WAV loopback only; physical speaker-to-microphone performance is not yet measured. The
          receiver auto-detects the profile.
        </Notice>
      )}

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
          if (!busy) pick(e.dataTransfer.files[0]);
        }}
        onClick={() => !busy && inputRef.current?.click()}
      >
        <input ref={inputRef} type="file" hidden onChange={(e) => pick(e.target.files?.[0])} />
        {file ? (
          <span>
            <strong>{file.name}</strong> — click or drop to choose another file
          </span>
        ) : (
          <span>Drop any file here, or click to choose (limit {formatBytes(limit)})</span>
        )}
      </div>

      <details className="bench-gen">
        <summary className="small">Benchmark mode: generate a test payload</summary>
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
              {BENCH_SIZES.map((s) => (
                <option key={s} value={s}>
                  {formatBytes(s)}
                </option>
              ))}
            </select>
          </label>
          <label>
            Seed
            <input type="number" value={benchSeed} onChange={(e) => setBenchSeed(Number(e.target.value) || 0)} style={{ width: '6em' }} />
          </label>
          <button disabled={busy} onClick={makeBench}>
            Use test payload
          </button>
        </div>
      </details>

      {error && <Notice kind="error">{error}</Notice>}

      {plan && estimate && (
        <div className="stats">
          <Stat label="File">{plan.meta.name}</Stat>
          <Stat label="Original size">{formatBytes(plan.meta.originalSize)} ({plan.meta.originalSize} B)</Stat>
          <Stat label="Transmitted payload">
            {formatBytes(plan.meta.fileSize)} ({compressionName(plan.meta.compression)}
            {plan.meta.compression ? `, ${((plan.meta.fileSize / plan.meta.originalSize) * 100).toFixed(0)}%` : ''})
          </Stat>
          <Stat label="Profile">
            <span className={`gen-badge gen-${profileGeneration(plan.options.profile).toLowerCase()}`}>{profileGeneration(plan.options.profile)}</span> {plan.options.profile.name}
          </Stat>
          <Stat label="Modulation">{modulationLabel(plan.options.profile)}</Stat>
          <Stat label="Packets">
            {plan.meta.packetCount} × {plan.meta.packetSize} B in {estimate.units} {plan.options.profile.kind === 'ofdm' ? 'bursts' : 'frames'}
          </Stat>
          <Stat label="Raw modulation rate">{fmtRate(estimate.raw)}</Stat>
          {plan.options.profile.kind === 'ofdm' && <Stat label="After channel coding">{fmtRate(estimate.info)}</Stat>}
          <Stat label="Est. duration per pass">{formatDuration(estimate.seconds)}</Stat>
          <Stat label="Est. payload throughput" title="Transmitted payload bits / total air time incl. preambles, training, headers, FEC, CRC, META repeats, gaps">
            {fmtRate(estimate.payloadGoodput)}
          </Stat>
          {plan.meta.compression ? (
            <Stat label="Est. original-file rate" title="Includes the compression gain — not a modem speed">
              {fmtRate(estimate.originalGoodput)}
            </Stat>
          ) : null}
          <Stat label="Hash + compression time">{plan.prepareMs.toFixed(1)} ms</Stat>
          <Stat label="Transfer ID">{plan.transferId.toString(16).padStart(8, '0')}</Stat>
          <Stat label="SHA-256 (original)">
            <code className="hash">{toHex(plan.meta.sha256)}</code>
          </Stat>
        </div>
      )}

      <div className="buttons">
        <button className="primary" disabled={!plan || busy || passes > 0} onClick={() => play(fullSequence, 'full')}>
          Start transmission
        </button>
        <button disabled={!busy} onClick={stop}>
          Stop
        </button>
        <button disabled={!plan || busy || (passes === 0 && status !== 'stopped')} onClick={() => play(fullSequence, 'repeat')}>
          Repeat transmission
        </button>
        <button disabled={!plan || exporting !== null} onClick={doExport}>
          {exporting !== null ? `Exporting… ${(exporting * 100).toFixed(0)}%` : 'Export encoded WAV'}
        </button>
      </div>

      {plan && (
        <div className="row">
          <label className="grow">
            Resend only packets (from the receiver's "missing" list)
            <input placeholder="e.g. 3-5, 9, 12" value={selection} onChange={(e) => setSelection(e.target.value)} disabled={busy} />
          </label>
          <button disabled={busy || !selection.trim()} onClick={playSelection}>
            Send selected
          </button>
        </div>
      )}

      {plan && (
        <>
          <h3>Sender playback progress</h3>
          <Progress
            value={progress ? progress.elapsed / progress.duration : 0}
            label={
              progress
                ? `${formatDuration(progress.elapsed)} / ${formatDuration(progress.duration)} — frame ${Math.max(0, frameIdx + (frameIdx < progress.total ? 1 : 0))}/${progress.total}`
                : 'not started'
            }
          />
          <div className="stats">
            <Stat label="Status">
              {status === 'playing' && progress?.index === -1 ? 'playing lead-in' : status}
              {status === 'playing' && progress?.frame ? ` — ${progress.frame.type.toUpperCase()} ${progress.frame.type === 'data' ? `#${progress.frame.seq}` : ''}` : ''}
            </Stat>
            <Stat label="Completed passes">{passes}</Stat>
            {progress && (
              <>
                <Stat label="Output sample rate">
                  {progress.sampleRate} Hz{progress.signalRate !== progress.sampleRate ? ` (resampled from ${progress.signalRate} Hz)` : ''}
                </Stat>
                <Stat label="Output peak / RMS">
                  {progress.peak.toFixed(2)} / {progress.rms.toFixed(3)}
                </Stat>
                {progress.clipped !== null && <Stat label="Samples limited (PAPR control)">{(progress.clipped * 100).toFixed(2)}%</Stat>}
              </>
            )}
          </div>
          <p className="muted small">
            This shows what the speaker has <em>played</em>. Transmission is one-way: the sender cannot know whether the receiver decoded it. Check the
            receiver; if packets are missing, press <em>Repeat transmission</em> (the receiver keeps what it already has) or resend just the missing packets.
          </p>
        </>
      )}

      <BenchmarkLog title="Sender run log (measured playback)" rows={records} columns={SEND_COLUMNS} onClear={() => setRecords([])} filePrefix="afx-sender-runs" />
    </section>
  );
}
