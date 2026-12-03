import { useEffect, useMemo, useRef, useState } from 'react';
import { AcousticPlayer, exportWav, type PlaybackProgress } from '../audio/player';
import { MfskModulator } from '../modem/mfskModulator';
import { rawBitrate } from '../modem/profiles';
import { maxFileSize, renderOptions, resolveProfile, type AppSettings } from '../settings';
import { transmissionSampleCount } from '../transfer/render';
import { TransmissionPlan, type PlannedFrame } from '../transfer/sender';
import { formatBytes, formatDuration, parseRanges, toHex } from '../utils/bytes';
import { Notice, Progress, Stat } from './ui';

type Status = 'idle' | 'preparing' | 'playing' | 'finished' | 'stopped';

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
  const playerRef = useRef<AcousticPlayer | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  const resolved = resolveProfile(settings);
  const profile = resolved.ok ? resolved.profile : null;
  const limit = maxFileSize(settings);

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
          { profile, packetSize: settings.packetSize, metaInterval: settings.metaInterval, maxFileSize: limit },
        );
        if (!cancelled) setPlan(p);
      } catch (e) {
        if (!cancelled) setError((e as Error).message);
      }
    })();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [file, JSON.stringify(profile), settings.packetSize, settings.metaInterval, limit]);

  useEffect(() => () => playerRef.current?.stop(), []);
  useEffect(() => onBusy(status === 'playing' || status === 'preparing'), [status, onBusy]);

  const fullSequence = useMemo(() => plan?.sequence() ?? [], [plan]);
  const estimate = useMemo(() => {
    if (!plan) return null;
    const mod = new MfskModulator(plan.options.profile.modem, 48000, settings.amplitude);
    const seconds = transmissionSampleCount(plan, fullSequence, mod, renderOptions(settings)) / 48000;
    return { seconds, goodput: (plan.meta.fileSize * 8) / seconds };
  }, [plan, fullSequence, settings]);

  const pick = (f: File | undefined | null) => {
    if (!f) return;
    setFile(f);
    setStatus('idle');
    setProgress(null);
  };

  const play = async (sequence: PlannedFrame[]) => {
    if (!plan) return;
    setError(null);
    setStatus('preparing');
    const player = (playerRef.current ??= new AcousticPlayer());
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
      void play(plan.sequence(packets));
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const doExport = async () => {
    if (!plan) return;
    setExporting(0);
    try {
      const blob = await exportWav(plan, fullSequence, settings.amplitude, renderOptions(settings), 48000, setExporting);
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `${plan.meta.name}.afx-${plan.transferId.toString(16)}.wav`;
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

      {error && <Notice kind="error">{error}</Notice>}

      {plan && estimate && (
        <div className="stats">
          <Stat label="File">{plan.meta.name}</Stat>
          <Stat label="Size">{formatBytes(plan.meta.fileSize)} ({plan.meta.fileSize} B)</Stat>
          <Stat label="Packets">
            {plan.meta.packetCount} × {plan.meta.packetSize} B
          </Stat>
          <Stat label="Frames per pass">{fullSequence.length} (incl. META/END)</Stat>
          <Stat label="Est. duration per pass">{formatDuration(estimate.seconds)}</Stat>
          <Stat label="Raw modulation rate">{rawBitrate(plan.options.profile.modem)} bit/s</Stat>
          <Stat label="Est. payload throughput" title="File bits / total air time, including preambles, headers, FEC, CRC, META repeats and gaps">
            {estimate.goodput.toFixed(0)} bit/s
          </Stat>
          <Stat label="Transfer ID">{plan.transferId.toString(16).padStart(8, '0')}</Stat>
          <Stat label="SHA-256">
            <code className="hash">{toHex(plan.meta.sha256)}</code>
          </Stat>
        </div>
      )}

      <div className="buttons">
        <button className="primary" disabled={!plan || busy || passes > 0} onClick={() => play(fullSequence)}>
          Start transmission
        </button>
        <button disabled={!busy} onClick={stop}>
          Stop
        </button>
        <button disabled={!plan || busy || (passes === 0 && status !== 'stopped')} onClick={() => play(fullSequence)}>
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
            {progress && <Stat label="Output sample rate">{progress.sampleRate} Hz</Stat>}
          </div>
          <p className="muted small">
            This shows what the speaker has <em>played</em>. Transmission is one-way: the sender cannot know whether the receiver decoded
            it. Check the receiver; if packets are missing, press <em>Repeat transmission</em> (the receiver keeps what it already has) or
            resend just the missing packets.
          </p>
        </>
      )}
    </section>
  );
}
