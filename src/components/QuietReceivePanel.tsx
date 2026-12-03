import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { checkEnvironment } from '../audio/environment';
import { decodeRecording, MicReceiver, type DecoderConfig, type MicInfo, type ReceivedFile, type SessionCallbacks } from '../audio/receiverSession';
import type { WaveformAnalysis } from '../modem/quiet/spectrum';
import { QUIET_BANDS, validateQuietConfig, QUIET_PRESETS } from '../modem/quiet/profiles';
import { maxFileSize, quietListenProfiles, quietSendProfile, type AppSettings } from '../settings';
import type { EngineSnapshot } from '../transfer/engine';
import type { ToneReport } from '../workers/messages';
import { formatBytes } from '../utils/bytes';
import { AnalysisStats, QUIET_DESCRIPTION, QuietSafetyNote, SpectrumChart, TEST_TONES } from './QuietCommon';
import { ReceivedFileCard } from './ReceivePanel';
import { Notice, Progress, Stat } from './ui';

export function QuietReceivePanel({ settings, onBusy }: { settings: AppSettings; onBusy: (b: boolean) => void }) {
  const env = useMemo(() => checkEnvironment(), []);
  const [listening, setListening] = useState(false);
  const [mic, setMic] = useState<MicInfo | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [snap, setSnap] = useState<EngineSnapshot | null>(null);
  const [spectrum, setSpectrum] = useState<{ analysis: WaveformAnalysis; tones: ToneReport[] } | null>(null);
  const [files, setFiles] = useState<Array<ReceivedFile & { url: string }>>([]);
  const [importing, setImporting] = useState(false);
  const [source, setSource] = useState<'mic' | 'wav' | null>(null);
  const [lastProgressAt, setLastProgressAt] = useState(0);
  const wavInput = useRef<HTMLInputElement>(null);

  const callbacks: SessionCallbacks = useMemo(
    () => ({
      onSnapshot: (s) => setSnap(s),
      onLogs: () => {},
      onFile: (f) => {
        const url = URL.createObjectURL(new Blob([f.bytes.buffer as ArrayBuffer], { type: 'application/octet-stream' }));
        setFiles((list) => (list.some((x) => x.transferId === f.transferId) ? list : [{ ...f, url }, ...list]));
      },
      onError: setError,
      onSpectrum: (m) => setSpectrum({ analysis: m.analysis, tones: m.tones }),
    }),
    [],
  );
  const receiverRef = useRef<MicReceiver | null>(null);
  receiverRef.current ??= new MicReceiver(callbacks);
  useEffect(() => () => receiverRef.current?.reset(), []);
  useEffect(() => onBusy(listening || importing), [listening, importing, onBusy]);

  const listen = quietListenProfiles(settings);
  const selected = quietSendProfile(settings);
  // Spectrum band shown: the selected profile's band, or the union of the listened profiles.
  const band = selected.ok ? { loHz: selected.config.loHz, hiHz: selected.config.hiHz } : { loHz: 17500, hiHz: 21000 };
  const config = (): DecoderConfig | null =>
    listen.profiles.length
      ? { profiles: listen.profiles, maxFileSize: maxFileSize(settings), detectionThreshold: settings.v5.detectionThreshold, spectrum: { ...band, testTones: TEST_TONES } }
      : null;

  const start = async () => {
    const cfg = config();
    if (!cfg) return;
    setError(null);
    try {
      const info = await receiverRef.current!.start(cfg);
      setMic(info);
      setListening(true);
      setSource('mic');
    } catch (e) {
      setError((e as Error).message);
    }
  };
  const stop = useCallback(() => {
    receiverRef.current?.stop();
    setListening(false);
  }, []);
  const reset = () => {
    receiverRef.current?.reset();
    setListening(false);
    setSnap(null);
    setSpectrum(null);
  };
  const resetTones = () => receiverRef.current?.resetSpectrum();

  const importWav = async (file: File | undefined) => {
    const cfg = config();
    if (!file || !cfg) return;
    stop();
    setError(null);
    setImporting(true);
    setSource('wav');
    setSnap(null);
    try {
      await decodeRecording(file, { ...cfg, spectrum: undefined }, callbacks);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setImporting(false);
    }
  };

  const t = snap?.transfers.find((x) => x.status !== 'verified') ?? snap?.transfers[0] ?? null;
  const received = t?.received ?? 0;
  useEffect(() => setLastProgressAt(snap?.streamSeconds ?? 0), [received, t?.transferId]);
  const stalled = !!t && t.status !== 'verified' && snap !== null && snap.streamSeconds - lastProgressAt > 30;
  // Profiles that the actual microphone rate cannot support (validated against the real rate after start).
  const unsupportedAtMic = mic ? QUIET_PRESETS.filter((p) => validateQuietConfig(p.config, mic.sampleRate).length).map((p) => p.name) : [];
  const detecting = !!snap && snap.sync !== 'searching';
  const toneRows = (spectrum?.tones ?? []).filter((x) => !mic || x.hz <= mic.sampleRate / 2 - 1000);

  return (
    <section className="panel">
      <h2>Receive quietly</h2>
      <Notice kind="info">
        {QUIET_DESCRIPTION} The sending device must also have Quiet transmission on. A file is offered only after its SHA-256 matches.
      </Notice>
      <QuietSafetyNote />
      {env.problems.map((p) => <Notice kind="error" key={p}>{p}</Notice>)}
      {!listen.profiles.length && <Notice kind="error">No valid quiet profile to listen for{listen.errors.length ? `: ${listen.errors.join('; ')}` : ''}.</Notice>}

      <div className="buttons">
        <button className="primary" disabled={listening || importing || !listen.profiles.length || !env.getUserMedia} onClick={start}>Start listening</button>
        <button disabled={!listening} onClick={stop}>Stop listening</button>
        <button disabled={importing} onClick={() => wavInput.current?.click()}>{importing ? 'Decoding…' : 'Import WAV…'}</button>
        <button disabled={listening || importing} onClick={reset}>Clear</button>
        <input ref={wavInput} type="file" hidden accept=".wav,audio/wav,audio/x-wav" onChange={(e) => { void importWav(e.target.files?.[0]); e.target.value = ''; }} />
      </div>
      {listening && <p className="mic-on">● Microphone on — listening for quiet transmissions</p>}

      <div className="stats">
        <Stat label="Source">{source === 'mic' ? (listening ? 'microphone (live)' : 'microphone (stopped)') : source === 'wav' ? 'imported WAV' : '—'}</Stat>
        <Stat label="Sample rate">{snap ? `${snap.sampleRate} Hz` : mic ? `${mic.sampleRate} Hz` : '—'}</Stat>
        <Stat label="Listening for">{listen.profiles.length === 1 ? listen.profiles[0].name : `${listen.profiles.length} quiet profiles`}</Stat>
        <Stat label="Signal">{!snap ? '—' : detecting ? `quiet signal: ${snap.sync}` : snap.frames.valid ? 'idle (frames received earlier)' : 'searching'}</Stat>
        <Stat label="Frames OK / failed">{snap ? `${snap.frames.valid} / ${snap.frames.corrupt}` : '—'}</Stat>
        <Stat label="Last frame">{snap?.lastFrame ? `${snap.lastFrame.type} · tone contrast ${snap.lastFrame.contrastDb.toFixed(1)} dB · sync ${(snap.lastFrame.preambleScore * 100).toFixed(0)} %` : '—'}</Stat>
      </div>
      {mic && (
        <p className="small muted">
          Microphone: {mic.label || 'default'} · echo cancellation {String(mic.applied.echoCancellation ?? 'unknown')} · noise suppression{' '}
          {String(mic.applied.noiseSuppression ?? 'unknown')} · auto gain {String(mic.applied.autoGainControl ?? 'unknown')} (requested: all off; browsers may
          ignore the request, and processing can remove high frequencies).
        </p>
      )}
      {unsupportedAtMic.length > 0 && <Notice kind="warn">At {mic?.sampleRate} Hz these profiles cannot be received: {unsupportedAtMic.join('; ')}.</Notice>}
      {listen.skipped.length > 0 && <p className="small muted">Not listened for (unsupported): {listen.skipped.join('; ')}</p>}

      {t && t.status !== 'verified' && (
        <>
          <Progress value={t.packetCount ? received / t.packetCount : 0} label={`${t.name ?? 'Receiving'}: ${received} / ${t.packetCount ?? '?'} packets${t.fileSize != null ? ` (${formatBytes(t.fileSize)})` : ''}`} />
          {t.packetCount != null && t.missing ? <p className="small">Missing packets: <code>{t.missingRanges}</code> — ask the sender to send these (Send → “Send only packets”).</p> : null}
          {t.status === 'failed' && <Notice kind="error">Verification failed: the reconstructed file does not match its SHA-256. Nothing was saved. Ask the sender to send again.</Notice>}
        </>
      )}
      {stalled && (
        <Notice kind="warn">
          No progress for 30 s. These devices may not reproduce or capture the selected frequencies reliably. Try: moving the devices closer or
          pointing the speaker at the microphone; another quiet profile (e.g. 17.5–19 kHz Compatibility) on the sender; a moderately higher
          volume; or turn Quiet transmission off on both devices to use the audible modes. Packets received so far are kept.
        </Notice>
      )}
      {error && <Notice kind="error">{error}</Notice>}
      {files.map((f) => <ReceivedFileCard key={f.transferId} file={f} />)}

      {spectrum && (
        <details open>
          <summary>Input spectrum (microphone, digital levels)</summary>
          <SpectrumChart analysis={spectrum.analysis} loHz={band.loHz} hiHz={band.hiHz} title={`Last ${spectrum.analysis.seconds.toFixed(2)} s of microphone input`} />
          <AnalysisStats a={spectrum.analysis} />
          <p className="small muted">These are recorded sample levels (they include the microphone and browser processing), not sound-pressure measurements.</p>
        </details>
      )}
      <details>
        <summary>Frequency compatibility test results</summary>
        <p className="small">
          Press <em>Start listening</em>, then <em>Reset test results</em>, then <em>Play test tones</em> on the sending device. A tone counts as
          detected at ≥ 10 dB above the local noise floor. Signal strength is relative (dBFS at this microphone), and attenuation can only be
          compared between tones played at the same level.
        </p>
        <button disabled={!listening} onClick={resetTones}>Reset test results</button>
        {toneRows.length > 0 && (
          <table className="queue small">
            <thead><tr><th>Tone</th><th>Detected</th><th>Measured at</th><th>Level (dBFS)</th><th>Noise floor</th><th>SNR</th><th>vs 18.5 kHz</th></tr></thead>
            <tbody>
              {toneRows.map((x) => {
                const ref = toneRows.find((r) => r.hz === 18500);
                return (
                  <tr key={x.hz}>
                    <td>{(x.hz / 1000).toFixed(1)} kHz</td>
                    <td>{x.detected ? 'yes' : 'no'}</td>
                    <td>{x.detected ? `${(x.detectedHz / 1000).toFixed(3)} kHz` : '—'}</td>
                    <td>{x.levelDb.toFixed(1)}</td>
                    <td>{x.noiseDb.toFixed(1)}</td>
                    <td>{x.snrDb.toFixed(1)} dB</td>
                    <td>{ref?.detected && x.detected ? `${(x.levelDb - ref.levelDb).toFixed(1)} dB` : '—'}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
        <p className="small muted">Bands: {QUIET_BANDS.map((b) => b.name).join(' · ')}</p>
      </details>
    </section>
  );
}
