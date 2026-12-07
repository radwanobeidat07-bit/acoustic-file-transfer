import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { checkEnvironment } from '../audio/environment';
import { decodeRecording, MicReceiver, type AudioHealth, type DecoderConfig, type MicInfo, type SessionCallbacks } from '../audio/receiverSession';
import { MicError, micDiagnosticsText, type MicDiagnostics } from '../audio/microphone';
import { ReceivedList, SuccessCard, type ReceivedEntry } from './ReceivedFiles';
import { ObjectUrls } from '../utils/save';
import { SEALED_MIME } from '../security/names';
import { openFile, OpenError, ReplayGuard } from '../security/envelope';
import { securityKv, securityStore } from '../security/identity';
import { hex } from '../security/bytes';
import { useSecurity } from '../security/useSecurity';
import type { WaveformAnalysis } from '../modem/quiet/spectrum';
import { QUIET_BANDS, validateQuietConfig, QUIET_PRESETS } from '../modem/quiet/profiles';
import { PROFILES } from '../modem/profiles';
import { maxFileSize, quietAmplitude, quietListenProfiles, quietSendProfile, type AppSettings } from '../settings';
import type { EngineSnapshot } from '../transfer/engine';
import type { TransferSnapshot } from '../transfer/receiver';
import type { ToneReport } from '../workers/messages';
import { formatBytes } from '../utils/bytes';
import { AnalysisStats, QUIET_DESCRIPTION, QuietSafetyNote, SpectrumChart, TEST_TONES } from './QuietCommon';
import { Notice, Progress, Stat } from './ui';
import { copyText, receiverReport } from '../v71/report';
import { APP_VERSION, BUILD_ID, buildInfoText } from '../version';
import { bandEdges, getQ6Profile, Q6_BANDS } from '../modem/quiet6/params';
import { platform } from '../platform/runtime';
import type { DecoderState } from '../audio/pipelineHealth';
import { v82ReceiverMode } from '../diagFlags';
import { useDeveloperMode } from '../useDeveloperMode';
import type { Q6Snapshot } from '../transfer/engine';

const db = (x: number | null | undefined, d = 1) => (x == null || !Number.isFinite(x) ? '—' : `${x.toFixed(d)} dB`);

/** V6 receiver diagnostics (engineering detail, collapsed by default). */
function Q6Diagnostics({ q }: { q: Q6Snapshot }) {
  const live = q.bands.filter((b) => b.detections || b.state !== 'search');
  const last = q.lastBurst;
  return (
    <details>
      <summary>V6 receiver diagnostics</summary>
      <table className="kv small">
        <tbody>
          <tr><th>Microphone level (raw / in band)</th><td>{db(q.rawRmsDb)}FS / {db(Math.max(...q.bands.map((b) => b.bandRmsDb)))}FS{q.clippedSamples ? ` · ${q.clippedSamples} clipped samples (input overload: lower the sender volume or move apart)` : ''}</td></tr>
          <tr><th>Last burst</th><td>{last ? `${last.band} · ${last.modeLabel} · SNR ${db(last.snrDb)} · EVM ${db(last.evmDb)} · correlation ${(last.score * 100).toFixed(0)} % · CFO ${last.cfoHz.toFixed(1)} Hz · ${last.impulseCells} impulse-hit cells · ${last.correctedBits} corrected bits` : '—'}</td></tr>
          <tr><th>Bursts OK / corrupt (CRC-32) / header rejected</th><td>{q.bursts} / {q.corruptBursts} / {q.bands.reduce((a, b) => a + b.headerFailures, 0)}</td></tr>
          <tr><th>Impulses blanked</th><td>{q.blanked}</td></tr>
          {q.bands.map((b) => (
            <tr key={b.key}><th>{b.label}</th><td>{b.state} · peak correlation {(b.recentPeak * 100).toFixed(0)} % · noise floor {db(b.noiseFloorDb)}FS · detections {b.detections}{b.tonalHz.length ? ` · tones removed at ${b.tonalHz.map((h) => (h / 1000).toFixed(2)).join(', ')} kHz` : ''}</td></tr>
          ))}
          {q.rejections.length > 0 && <tr><th>Recent rejections</th><td>{q.rejections.slice(-5).map((r) => r.reason).join(' · ')}</td></tr>}
          <tr><th>Acquired bursts by stage</th><td>decoded {q.stageCounts.decoded} · header rejected {q.stageCounts.headerRejected} · frame CRC failed {q.stageCounts.crcFailed} · abandoned (new burst inside a claimed body) {q.stageCounts.superseded}</td></tr>
        </tbody>
      </table>
      {live.length === 0 && <p className="small muted">No V6 preamble detected yet.</p>}
      {q.journal.length > 0 && (
        <>
          <p className="small muted">
            Packet journal (most recent acquired bursts). A burst that was never acquired cannot appear here: it shows only as a missing packet
            (inferred). “CRC failed” bursts were detected and synchronised but their data was damaged.
          </p>
          <table className="queue small">
            <thead><tr><th>t (s)</th><th>Stage</th><th>Frame</th><th>Result</th><th>Sync</th><th>Level</th><th>SNR</th><th>CFO</th><th>Bits corrected</th></tr></thead>
            <tbody>
              {q.journal.slice(-24).reverse().map((j, i) => (
                <tr key={i}>
                  <td>{j.t.toFixed(2)}</td>
                  <td>{j.stage}</td>
                  <td>{j.frame ?? '—'}</td>
                  <td>{j.outcome ?? j.reason ?? '—'}</td>
                  <td>{(j.score * 100).toFixed(0)} %</td>
                  <td>{db(j.levelDb)}</td>
                  <td>{db(j.snrDb)}</td>
                  <td>{j.cfoHz != null ? `${j.cfoHz.toFixed(1)} Hz` : '—'}</td>
                  <td>{j.correctedBits ?? '—'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </>
      )}
    </details>
  );
}

/** V7.1 user-facing state of a transfer (recovery-aware). */
function transferStatus(t: TransferSnapshot, snap: EngineSnapshot, stalled: boolean): string {
  if (t.status === 'verified') return 'Completed — SHA-256 verified';
  if (t.status === 'verifying') return t.erasure?.reconstructed ? 'Reconstructing missing packets — verifying the file' : 'Verifying the file';
  if (t.status === 'failed') return 'Incomplete: verification failed';
  const last = snap.quiet6?.journal.at(-1);
  const reply = snap.repairReplies?.filter((r) => r.transferId === t.transferId).at(-1);
  const recentReply = reply && snap.repairReplies && reply === snap.repairReplies.at(-1) && last && last.frame?.startsWith('TRAILER');
  if (t.packetCount == null) return 'Receiving file (waiting for the file description)';
  if (recentReply && reply.message === 'need') {
    // V7.2: tell "decided" from "playing" from "played" (playback timestamps of the reply).
    if (reply.playStartT == null) return `Requesting repair: ${reply.needed} more packet(s) needed (request queued)`;
    if (reply.playEndT == null) return `Requesting repair: sending the request (${reply.needed} more packet(s) needed)`;
    return `Repair requested (${reply.needed} more packet(s)) — waiting for the sender's repair packets`;
  }
  if (last?.frame?.startsWith('REPAIR')) return reply ? 'Receiving repair packets' : 'Receiving recovery packets';
  if (stalled) return `Incomplete: ${t.erasure ? t.erasure.neededTotal : (t.missing ?? 0)} more packet(s) needed`;
  return 'Receiving file';
}

/** V8: one plain-language receiver state (microphone first, then the transfer). */
function receiverState(a: {
  starting: boolean;
  listening: boolean;
  health: AudioHealth | null;
  micErr: MicError | null;
  t: TransferSnapshot | null;
  snap: EngineSnapshot | null;
  stalled: boolean;
  /** V9.2: decoder liveness (MicReceiver.pipeline()). */
  pipe?: DecoderState | null;
}): { text: string; detail?: string; kind: 'ready' | 'problem' | 'busy' | 'idle' } {
  if (a.starting) return { text: 'Initializing microphone…', kind: 'busy' };
  if (a.micErr) return { text: a.micErr.kind === 'permission-denied' ? 'Microphone permission required' : 'Microphone could not start', kind: 'problem' };
  if (!a.listening) return { text: 'Not listening — press Start listening', kind: 'idle' };
  const h = a.health;
  if (!h || h.state === 'starting') return { text: 'Initializing microphone… (waiting for audio)', kind: 'busy' };
  if (h.state !== 'running') return { text: 'Microphone interrupted', detail: h.detail, kind: 'problem' };
  // V9.2: samples at the microphone are not enough: the decoder must be processing them.
  const pp = a.pipe;
  if (pp && pp.state === 'starting') return { text: 'Starting the decoder…', detail: pp.detail, kind: 'busy' };
  if (pp && (pp.state === 'failed' || pp.state === 'stalled')) return { text: 'Microphone works, but the decoder is not running', detail: pp.detail, kind: 'problem' };
  const active = a.t && a.t.status !== 'verified' ? a.t : null;
  if (active && a.snap) {
    const s = transferStatus(active, a.snap, a.stalled);
    return { text: s, kind: s.startsWith('Incomplete') ? 'problem' : 'busy' };
  }
  if (a.snap && a.snap.sync !== 'searching') return { text: 'Incoming transmission detected', kind: 'busy' };
  if (pp && pp.state === 'behind') return { text: 'Listening, but decoding is delayed', detail: pp.detail, kind: 'problem' };
  return { text: 'Ready to receive', detail: pp ? 'The microphone is delivering audio and the decoder is processing it in real time.' : 'The microphone is delivering audio.', kind: 'ready' };
}

export function QuietReceivePanel({ settings, onBusy }: { settings: AppSettings; onBusy: (b: boolean) => void }) {
  const dev = useDeveloperMode();
  const env = useMemo(() => checkEnvironment(), []);
  const [listening, setListening] = useState(false);
  const [mic, setMic] = useState<MicInfo | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [snap, setSnap] = useState<EngineSnapshot | null>(null);
  const [spectrum, setSpectrum] = useState<{ analysis: WaveformAnalysis; filtered?: WaveformAnalysis; tones: ToneReport[] } | null>(null);
  const [files, setFiles] = useState<ReceivedEntry[]>([]);
  /** V8: the file whose success card is shown (stays until dismissed). */
  const [shownId, setShownId] = useState<number | null>(null);
  const [starting, setStarting] = useState(false);
  const [health, setHealth] = useState<AudioHealth | null>(null);
  const [micErr, setMicErr] = useState<MicError | null>(null);
  const [micDiag, setMicDiag] = useState<MicDiagnostics | null>(null);
  // V9.2: re-evaluate decoder liveness every second while listening (a dead decoder sends nothing).
  const [, setTick] = useState(0);
  useEffect(() => {
    if (!listening) return;
    const id = window.setInterval(() => setTick((x) => x + 1), 1000);
    return () => window.clearInterval(id);
  }, [listening]);
  const urls = useRef(new ObjectUrls());
  const [opening, setOpening] = useState(false);
  const [securityError, setSecurityError] = useState<string | null>(null);
  const security = useSecurity();
  const maxSizeRef = useRef(maxFileSize(settings));
  maxSizeRef.current = maxFileSize(settings);
  const [importing, setImporting] = useState(false);
  const [source, setSource] = useState<'mic' | 'wav' | null>(null);
  const [lastProgressAt, setLastProgressAt] = useState(0);
  const [copied, setCopied] = useState<string | null>(null);
  const wavInput = useRef<HTMLInputElement>(null);

  const callbacks: SessionCallbacks = useMemo(
    () => ({
      onSnapshot: (s) => { setSnap(s); platform.noteTransfers(s.transfers); platform.noteSnapshot(s); if (s.sync !== 'searching') platform.noteActivity(); },
      onLogs: () => {},
      // V9: messages, presence, games and ranging frames heard while receiving files.
      onApp: (d, snr, band, extra) => platform.ingest(d, snr, band, extra),
      onQ6Sync: () => platform.noteActivity(),
      onFile: (f, acceptSecure) => {
        const add = (e: ReceivedEntry) => {
          setFiles((list) => (list.some((x) => x.transferId === e.transferId) ? list : [e, ...list]));
          setShownId(e.transferId);
        };
        if (f.mime !== SEALED_MIME) {
          platform.noteFile(f.name, f.bytes); // V9.4: a diagnostic test file is also recorded in the link report
          const url = urls.current.get(String(f.transferId), () => new Blob([f.bytes.buffer as ArrayBuffer], { type: f.mime || 'application/octet-stream' }));
          add({ ...f, url, receivedAt: performance.now(), security: null });
          return;
        }
        // V8: an encrypted envelope (its transport SHA-256 already matched). Authenticate and decrypt
        // before anything is shown or saved; on any failure nothing is released.
        setOpening(true);
        setSecurityError(null);
        void (async () => {
          try {
            const store = securityStore();
            const me = await store.peekIdentity();
            if (!me) throw new OpenError('unknown-sender', 'An encrypted file arrived, but this device has never been paired. Pair the devices under Nearby → Pair a device, then ask the sender to send again.');
            const o = await openFile(me, await store.trusted(), f.bytes, new ReplayGuard(securityKv()), { maxSize: maxSizeRef.current });
            const url = urls.current.get(String(f.transferId), () => new Blob([o.bytes.buffer as ArrayBuffer], { type: o.mime || 'application/octet-stream' }));
            acceptSecure?.();
            const openingMs = f.verificationAt === undefined ? 0 : performance.timeOrigin + performance.now() - f.verificationAt;
            add({ ...f, receptionMs: f.receptionMs === undefined ? undefined : f.receptionMs + openingMs, name: o.name, mime: o.mime, bytes: o.bytes, sha256: hex(o.sha256), url, receivedAt: performance.now(), security: { encrypted: true, sender: o.sender.name, overheadBytes: o.overheadBytes, compressedPayloadBytes: o.compressed ? o.payloadBytes : undefined } });
          } catch (e) {
            setSecurityError(e instanceof OpenError ? e.message : `Security verification failed: ${(e as Error).message}. Nothing was saved.`);
          } finally {
            setOpening(false);
          }
        })();
      },
      onError: setError,
      onAudioState: (h) => setHealth(h),
      onSpectrum: (m) => setSpectrum({ analysis: m.analysis, filtered: m.filtered, tones: m.tones }),
    }),
    [],
  );
  const receiverRef = useRef<MicReceiver | null>(null);
  receiverRef.current ??= new MicReceiver(callbacks);
  useEffect(() => () => { receiverRef.current?.reset(); urls.current.revokeAll(); }, []);
  // V8: repair replies to paired senders are authenticated with the per-pair keys.
  useEffect(() => {
    receiverRef.current?.setControlKeys(Object.fromEntries(security.trusted.map((d) => [d.id, d.controlKey])));
  }, [security.trusted]);
  useEffect(() => onBusy(listening || importing), [listening, importing, onBusy]);
  useEffect(() => { platform.setExternal(receiverRef.current, listening && source === 'mic'); }, [listening, source]);
  useEffect(() => () => platform.setExternal(null, false), []);

  const v6 = settings.v6.modem === 'v6';
  // V7: the automatic receiver (default) also decodes audible V1/V2 one-way signals,
  // started by an activity gate; 'v6' keeps the preserved V6 receiver exactly.
  const auto = v6 && settings.v7.receiver === 'auto';
  const listen5 = quietListenProfiles(settings);
  // V6 receiver: all V6 bands (each validated against the real rate by the engine) plus,
  // optionally, the V5 profiles behind a band filter. Original V5: unchanged receiver.
  const listen = v6 ? { ...listen5, profiles: settings.v6.listenV5 ? listen5.profiles : [] } : listen5;
  const selected = quietSendProfile(settings);
  const q6sel = getQ6Profile(settings.v6.profile);
  // Spectrum band shown: the selected profile's band.
  const band = v6 && q6sel ? bandEdges(q6sel.band) : selected.ok ? { loHz: selected.config.loHz, hiHz: selected.config.hiHz } : { loHz: 17500, hiHz: 21000 };
  const bandShown = { loHz: 'lo' in band ? band.lo : band.loHz, hiHz: 'hi' in band ? band.hi : band.hiHz };
  const canListen = v6 || listen.profiles.length > 0;
  const config = (): DecoderConfig | null =>
    canListen
      ? {
          profiles: listen.profiles,
          maxFileSize: maxFileSize(settings),
          detectionThreshold: settings.v5.detectionThreshold,
          spectrum: { ...bandShown, testTones: TEST_TONES, filteredHz: v6 ? 16000 : undefined },
          // V9.4: the same bands, threshold and stages as the platform's own listener (src/platform/rxConfig.ts).
          // The V8.2 comparison mode keeps exactly the V8.2 band list.
          ...(v6 ? { quiet6: v82ReceiverMode() ? Q6_BANDS : platform.listenBands(), mfskPrefilterHz: settings.v6.v5Prefilter ? 16000 : null, q6Threshold: settings.v6.threshold, q6Stages: { blanking: settings.v6.blanking, notch: settings.v6.notch } } : {}),
          ...(auto ? { profiles: [...PROFILES, ...listen.profiles], audibleGate: {} } : {}),
          // V9.4: file-completion answers use the return profile validated for this device.
          ...(v6 && settings.v7.answerRepairs ? { repairAnswers: { amplitude: quietAmplitude(settings), turnaroundMs: 250, ...(v82ReceiverMode() ? {} : platform.answerTransport()) } } : {}),
          // V9.2 diagnostic comparison: Lab → Diagnostics can start this receiver with exactly the V8.2 configuration.
          ...(v6 && !v82ReceiverMode() ? { ranging: true, platform: true } : {}),
        }
      : null;

  const start = async () => {
    const cfg = config();
    if (!cfg) return;
    setError(null);
    setMicErr(null);
    setStarting(true);
    platform.yieldMicrophone(); // never two capture streams: Chats/Nearby listening hands over
    platform.ensurePlayer(); // V9.2: inside this tap, so automatic answers (announcement replies, acknowledgements) can play
    try {
      const info = await receiverRef.current!.start(cfg, undefined, { deviceId: platform.linkPrefs.inputDeviceId });
      setMic(info);
      setMicDiag(info.diagnostics);
      setListening(true);
      setSource('mic');
    } catch (e) {
      if (e instanceof MicError) {
        setMicErr(e);
        setMicDiag(e.diagnostics ?? receiverRef.current!.diagnostics);
      } else setError((e as Error).message);
    } finally {
      setStarting(false);
    }
  };
  /** V8: resume after an interruption (a fresh stream; the decoder keeps every packet). */
  const resume = async () => {
    receiverRef.current?.stop();
    setListening(false);
    await start();
  };
  const stop = useCallback(() => {
    receiverRef.current?.stop();
    setListening(false);
    setStarting(false);
  }, []);
  const reset = () => {
    receiverRef.current?.reset();
    setListening(false);
    setSnap(null);
    setSpectrum(null);
    setFiles([]);
    setShownId(null);
    urls.current.revokeAll();
  };
  const removeFile = (id: number) => {
    urls.current.revoke(String(id));
    setFiles((l) => l.filter((f) => f.transferId !== id));
    if (shownId === id) setShownId(null);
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
      await decodeRecording(file, { ...cfg, spectrum: undefined, repairAnswers: undefined }, { ...callbacks, onFile: (f) => callbacks.onFile({ ...f, receptionMs: undefined, verificationAt: undefined }) });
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
  const shown = files.find((f) => f.transferId === shownId) ?? null;
  const toneRows = (spectrum?.tones ?? []).filter((x) => !mic || x.hz <= mic.sampleRate / 2 - 1000);

  return (
    <section className="panel">
      {dev && <h2>{auto ? 'Receive (automatic: quiet and audible)' : 'Receive quietly'}</h2>}
      {!dev && <p className="small muted">Press Start listening, then send from the other device. Quiet and audible files are both recognised; a file is offered only after its integrity check passes.</p>}
      {dev && <Notice kind="info">
        {auto
          ? `Automatic receiver: no mode to choose — quiet (V6, V5) and audible one-way (V1, V2) transmissions are recognised by their own signatures. ${settings.v7.answerRepairs ? 'This device only transmits a short quiet reply when a V7.1 quiet sender asks for one (“done” or what is missing); it never transmits otherwise.' : 'This device only listens; it never transmits.'}`
          : `${QUIET_DESCRIPTION} The sending device must also have Quiet transmission on.`}{' '}
        A file is offered only after its SHA-256 matches.
      </Notice>}
      <QuietSafetyNote short={!dev} />
      {env.problems.map((p) => <Notice kind="error" key={p}>{p}</Notice>)}
      {!canListen && <Notice kind="error">No valid quiet profile to listen for{listen.errors.length ? `: ${listen.errors.join('; ')}` : ''}.</Notice>}

      <div className="buttons">
        <button className="primary" disabled={listening || starting || importing || !canListen || !env.getUserMedia} onClick={start}>Start listening</button>
        <button disabled={!listening && !starting} onClick={stop}>Stop listening</button>
        {dev && <button disabled={importing} onClick={() => wavInput.current?.click()}>{importing ? 'Decoding…' : 'Import WAV…'}</button>}
        {dev && <button disabled={listening || importing} onClick={reset}>Clear</button>}
        <input ref={wavInput} type="file" hidden accept=".wav,audio/wav,audio/x-wav" onChange={(e) => { void importWav(e.target.files?.[0]); e.target.value = ''; }} />
      </div>
      {(() => {
        const st = opening ? { text: 'Decrypting and authenticating…', kind: 'busy' as const, detail: undefined } : receiverState({ starting, listening, health, micErr, t, snap, stalled, pipe: receiverRef.current?.pipeline() ?? null });
        return (
          <>
            <p className={`receiver-state ${st.kind}`} role="status">{st.text}</p>
            {st.detail && <p className="small">{st.detail}</p>}
            {listening && health?.needsUser && <div className="buttons"><button className="primary big" onClick={() => void resume()}>Resume listening</button></div>}
          </>
        );
      })()}
      {shown && <SuccessCard file={shown} onDismiss={() => setShownId(null)} />}
      {micErr && <Notice kind="error">{micErr.message}</Notice>}
      {securityError && <Notice kind="error"><strong>Security verification failed.</strong> {securityError}</Notice>}
      {micDiag && (dev || micErr) && (
        <details open={!!micErr}>
          <summary>Microphone and audio diagnostics</summary>
          <pre className="small diag-text">{micDiagnosticsText(receiverRef.current?.diagnostics ?? micDiag)}</pre>
          <button onClick={() => void copyText(`${buildInfoText()}\n— microphone report —\n${micDiagnosticsText(receiverRef.current?.diagnostics ?? micDiag)}`).then((ok) => setCopied(ok ? 'Microphone report copied.' : 'Copying failed (clipboard not available).'))}>
            Copy microphone report
          </button>
        </details>
      )}

      {dev && <div className="stats">
        <Stat label="Source">{source === 'mic' ? (listening ? 'microphone (live)' : 'microphone (stopped)') : source === 'wav' ? 'imported WAV' : '—'}</Stat>
        <Stat label="Sample rate">{snap ? `${snap.sampleRate} Hz` : mic ? `${mic.sampleRate} Hz` : '—'}</Stat>
        <Stat label="Listening for">{auto ? `every type: V6 + ${listen.profiles.length ? 'V5 quiet + ' : ''}V1/V2 audible (automatic)` : v6 ? `V6 (all profiles)${listen.profiles.length ? ` + ${listen.profiles.length} V5 profiles` : ''}` : listen.profiles.length === 1 ? listen.profiles[0].name : `${listen.profiles.length} quiet profiles`}</Stat>
        <Stat label="Signal">{!snap ? '—' : detecting ? `${snap.detected ? `${snap.detected.generation} ` : ''}signal: ${snap.sync}` : snap.frames.valid ? `idle (last: ${snap.detected?.generation ?? '—'} ${snap.detected?.modulation ?? ''})` : 'searching'}</Stat>
        <Stat label="Frames OK / failed">{snap ? `${snap.frames.valid} / ${snap.frames.corrupt}` : '—'}</Stat>
        {listening && (() => {
          // V9.2: measured, never estimated: samples at the microphone vs samples the decoder processed.
          const pp = receiverRef.current?.pipeline();
          if (!pp) return null;
          return (
            <Stat label="Decoder">
              {pp.decoderSamples === null ? 'not reporting' : `${(pp.decoderSamples / pp.sampleRate).toFixed(1)} s processed of ${(pp.micFrames / pp.sampleRate).toFixed(1)} s captured`}
              {pp.backlogSec !== null ? ` · ${pp.backlogSec.toFixed(1)} s behind` : ''}
              {snap ? ` · CPU ${snap.processingLoad.toFixed(0)} % of real time` : ''}
            </Stat>
          );
        })()}
        <Stat label="Last frame">{snap?.lastFrame ? `${snap.lastFrame.type} · tone contrast ${snap.lastFrame.contrastDb.toFixed(1)} dB · sync ${(snap.lastFrame.preambleScore * 100).toFixed(0)} %` : '—'}</Stat>
      </div>}
      {dev && v6 && snap?.quiet6 && <Q6Diagnostics q={snap.quiet6} />}
      {dev && auto && snap?.gate && (
        <p className="small muted">
          Automatic receiver: audible decoders {snap.gate.open ? 'running (sound below 12 kHz)' : 'asleep (no audible activity)'} · woken {snap.gate.opens}× ·
          active {snap.gate.totalSeconds ? Math.round((snap.gate.openSeconds / snap.gate.totalSeconds) * 100) : 0} % of the time. Audible V3/V4 senders are
          decoded passively: this receiver never transmits, so they cannot get a confirmation.
        </p>
      )}
      {dev && snap && (snap.input.gaps > 0 || (snap.repairReplies?.length ?? 0) > 0) && (
        <p className="small muted">
          {snap.input.gaps > 0 ? `Audio input gaps: ${snap.input.gaps} (${snap.input.lostSamples} samples lost before the decoder). ` : ''}
          {snap.repairReplies?.length ? `Quiet replies sent to the sender: ${snap.repairReplies.map((r) => `${r.message === 'done' ? 'done' : `need ${r.needed}${r.noMeta ? ' + description' : ''}`}${r.playEndT == null ? (r.playStartT == null ? ' (queued)' : ' (playing)') : ''}`).join(', ')}.` : ''}
        </p>
      )}
      {dev && snap && ((snap.repairReplies?.length ?? 0) > 0 || (snap.repairTrailers?.length ?? 0) > 0 || snap.quiet6) && (
        <div className="buttons">
          <button
            onClick={() => {
              const tr = snap.repairTrailers ?? [];
              const rp = snap.repairReplies ?? [];
              const t0 = Math.min(tr[0]?.t ?? Infinity, rp[0]?.t ?? Infinity);
              void copyText(
                receiverReport({
                  version: `${APP_VERSION} (build ${BUILD_ID})`,
                  t0: isFinite(t0) ? t0 : 0,
                  mic,
                  transfer: t ? `${t.name ?? '?'} · ${t.status} · ${t.packetCount ?? '?'} packets · missing ${t.missingRanges || 'none'}${t.erasure ? ` · ${t.erasure.sourceReceived} received, ${t.erasure.reconstructed} rebuilt, ${t.erasure.repairsHeld} recovery held, ${t.erasure.neededTotal} more needed` : ''}` : undefined,
                  stageCounts: snap.quiet6?.stageCounts,
                  input: snap.input,
                  replies: rp,
                  trailers: tr,
                  journal: snap.quiet6?.journal.slice(-40),
                }),
              ).then((ok) => setCopied(ok ? 'Receiver report copied.' : 'Copying failed (clipboard not available).'));
            }}
          >
            Copy receiver report
          </button>
          {copied && <span className="small muted">{copied}</span>}
        </div>
      )}
      {dev && mic && (
        <p className="small muted">
          Microphone: {mic.label || 'default'} · echo cancellation {String(mic.applied.echoCancellation ?? 'unknown')} · noise suppression{' '}
          {String(mic.applied.noiseSuppression ?? 'unknown')} · auto gain {String(mic.applied.autoGainControl ?? 'unknown')} (requested: all off; browsers may
          ignore the request, and processing can remove high frequencies).
        </p>
      )}
      {unsupportedAtMic.length > 0 && <Notice kind="warn">At {mic?.sampleRate} Hz these profiles cannot be received: {unsupportedAtMic.join('; ')}.</Notice>}
      {dev && listen.skipped.length > 0 && <p className="small muted">Not listened for (unsupported): {listen.skipped.join('; ')}</p>}

      {t && t.status !== 'verified' && snap && (
        <>
          <Progress
            value={t.packetCount ? (t.erasure ? Math.min(1, (received + Math.min(t.erasure.repairsHeld, t.missing ?? 0)) / t.packetCount) : received / t.packetCount) : 0}
            label={`${received} of ${t.packetCount ?? '?'} file packets${t.fileSize != null ? ` · ${formatBytes(t.fileSize)}` : ''}`}
          />
          <p className="small muted">
            {t.name ?? 'Receiving'}
            {t.erasure ? ` · ${t.erasure.sourceReceived} received, ${t.erasure.reconstructed} rebuilt · ${t.erasure.repairsHeld} recovery packet(s) held${t.packetCount != null ? ` · ${t.erasure.neededTotal ? `${t.erasure.neededTotal} more needed` : 'enough to rebuild'}` : ''}` : ''}
          </p>
          {t.packetCount != null && t.missing && !t.erasure ? <p className="small">Missing packets: <code>{t.missingRanges}</code> — ask the sender to send these (Send → “Send only packets”).</p> : null}
          {t.packetCount != null && t.missing && t.erasure && t.erasure.neededTotal > 0 ? <p className="small">Missing file packets: <code>{t.missingRanges}</code>. Any {t.erasure.neededTotal} further packet(s) of this transfer complete it{settings.v7.answerRepairs ? ' — requested automatically from a sender that listens' : ''}.</p> : null}
          {t.status === 'failed' && <Notice kind="error">Verification failed: the reconstructed file does not match its SHA-256. Nothing was saved. Ask the sender to send again.</Notice>}
        </>
      )}
      {stalled && health?.state === 'running' && (
        <Notice kind="warn">
          No progress for 30 s. These devices may not reproduce or capture the selected frequencies reliably. Try: moving the devices closer or
          pointing the speaker at the microphone; another quiet profile (e.g. 17.5–19 kHz Compatibility) on the sender; a moderately higher
          volume; or turn Quiet transmission off on both devices to use the audible modes. Packets received so far are kept.
        </Notice>
      )}
      {error && <Notice kind="error">{error}</Notice>}
      <ReceivedList files={files.filter((f) => f.transferId !== shownId)} onRemove={removeFile} />

      {dev && spectrum && (
        <details open>
          <summary>Input spectrum (microphone, digital levels)</summary>
          <SpectrumChart analysis={spectrum.analysis} loHz={bandShown.loHz} hiHz={bandShown.hiHz} title={`Last ${spectrum.analysis.seconds.toFixed(2)} s of microphone input (raw)`} />
          <AnalysisStats a={spectrum.analysis} />
          {spectrum.filtered && (
            <SpectrumChart analysis={spectrum.filtered} loHz={bandShown.loHz} hiHz={bandShown.hiHz} title="The same input after the receiver's band filter (16 kHz high-pass): what the demodulators see" />
          )}
          <p className="small muted">These are recorded sample levels (they include the microphone and browser processing), not sound-pressure measurements.</p>
        </details>
      )}
      {dev && (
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
      )}
    </section>
  );
}
