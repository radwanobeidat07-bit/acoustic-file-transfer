import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { checkEnvironment } from '../audio/environment';
import { decodeRecording, MicReceiver, type DecoderConfig, type MicInfo, type ReceivedFile, type SessionCallbacks } from '../audio/receiverSession';
import { getProfile } from '../modem/profiles';
import { listenProfiles, maxFileSize, type AppSettings } from '../settings';
import { BENCH_STORAGE, loadRecords, saveRecords, type BenchRecord } from '../utils/benchmark';
import { compressionName } from '../utils/compression';
import { BenchmarkLog } from './BenchmarkLog';
import { APP_VERSION_LABEL } from '../version';
import { OfdmDiagnostics } from './OfdmDiagnostics';
import type { EngineSnapshot, LogEntry } from '../transfer/engine';
import type { TransferSnapshot } from '../transfer/receiver';
import { formatBytes, formatDuration } from '../utils/bytes';
import { classify } from '../utils/preview';
import { FilePreview } from './FilePreview';
import { Spectrum } from './Spectrum';
import { fmtDb, Notice, Progress, Stat } from './ui';

const MAX_LOG = 400;

function statusText(t: TransferSnapshot): string {
  switch (t.status) {
    case 'awaiting-meta':
      return 'receiving packets — waiting for metadata frame';
    case 'receiving':
      return t.failure ? `receiving (previous attempt failed: ${t.failure})` : 'receiving';
    case 'verifying':
      return 'all packets received — verifying SHA-256…';
    case 'verified':
      return 'VERIFIED — size and SHA-256 match';
    case 'failed':
      return `FAILED: ${t.failure}`;
  }
}

function demodText(s: EngineSnapshot): string {
  if (s.demod?.state === 'data') return `receiving MFSK frame (${s.demod.frameBytes} bytes so far)`;
  return s.sync;
}

const RX_COLUMNS = ['time', 'appVersion', 'generation', 'source', 'detected', 'file', 'originalBytes', 'payloadBytes', 'compression', 'packets', 'transferSec', 'payloadGoodputBps', 'originalGoodputBps', 'framesValid', 'framesInvalid', 'rsCorrectedBytes', 'sha256Verified'];

export function ReceivePanel({ settings, onBusy }: { settings: AppSettings; onBusy: (b: boolean) => void }) {
  const env = useMemo(() => checkEnvironment(), []);
  const [listening, setListening] = useState(false);
  const [mic, setMic] = useState<MicInfo | null>(null);
  const [permission, setPermission] = useState<string>('not requested');
  const [error, setError] = useState<string | null>(null);
  const [snap, setSnap] = useState<EngineSnapshot | null>(null);
  const [logs, setLogs] = useState<LogEntry[]>([]);
  const [files, setFiles] = useState<Array<ReceivedFile & { url: string }>>([]);
  const [importing, setImporting] = useState(false);
  const [source, setSource] = useState<'mic' | 'wav' | null>(null);
  const wavInput = useRef<HTMLInputElement>(null);

  const callbacks: SessionCallbacks = useMemo(
    () => ({
      onSnapshot: setSnap,
      onLogs: (entries) => setLogs((l) => [...l, ...entries].slice(-MAX_LOG)),
      onFile: (f) => {
        const url = URL.createObjectURL(new Blob([f.bytes.buffer as ArrayBuffer], { type: 'application/octet-stream' }));
        setFiles((list) => (list.some((x) => x.transferId === f.transferId) ? list : [{ ...f, url }, ...list]));
        pendingRecord.current = f;
      },
      onError: setError,
    }),
    [],
  );
  const [records, setRecords] = useState<BenchRecord[]>(() => loadRecords(BENCH_STORAGE.receive));
  const pendingRecord = useRef<ReceivedFile | null>(null);
  const sourceRef = useRef<'mic' | 'wav' | null>(null);
  sourceRef.current = source;
  useEffect(() => saveRecords(BENCH_STORAGE.receive, records), [records]);
  // Turn a verified file into a measurement record once the next snapshot (with frame counters) arrives.
  useEffect(() => {
    const f = pendingRecord.current;
    if (!f || !snap) return;
    pendingRecord.current = null;
    const sec = f.lastTime - f.firstTime;
    setRecords((r) => [
      ...r,
      {
        time: new Date().toISOString(),
        appVersion: APP_VERSION_LABEL,
        generation: snap.detected ? snap.detected.generation : null,
        source: sourceRef.current === 'wav' ? 'WAV import' : 'microphone',
        detected: snap.detected ? snap.detected.modulation : getProfile(f.profileId)?.name ?? `profile ${f.profileId}`,
        file: f.name,
        originalBytes: f.bytes.length,
        payloadBytes: f.payloadSize,
        compression: compressionName(f.compression),
        packets: f.packetCount,
        transferSec: Number(sec.toFixed(2)),
        payloadGoodputBps: sec > 0 ? Math.round((f.payloadSize * 8) / sec) : null,
        originalGoodputBps: sec > 0 ? Math.round((f.bytes.length * 8) / sec) : null,
        framesValid: snap.frames.valid,
        framesInvalid: snap.frames.corrupt,
        rsCorrectedBytes: snap.frames.correctedBytes,
        sha256Verified: true,
      },
    ]);
  }, [snap]);
  const receiverRef = useRef<MicReceiver | null>(null);
  receiverRef.current ??= new MicReceiver(callbacks);

  useEffect(() => () => receiverRef.current?.reset(), []);
  useEffect(() => onBusy(listening || importing), [listening, importing, onBusy]);

  const resolved = listenProfiles(settings);
  const config = (): DecoderConfig | null =>
    resolved.ok ? { profiles: resolved.profiles, maxFileSize: maxFileSize(settings), detectionThreshold: settings.detectionThreshold } : null;

  const start = async () => {
    const cfg = config();
    if (!cfg) return;
    setError(null);
    setPermission('requesting…');
    try {
      const info = await receiverRef.current!.start(cfg);
      setMic(info);
      setPermission('granted');
      setListening(true);
      setSource('mic');
    } catch (e) {
      setPermission('failed');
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
    setLogs([]);
  };

  const importWav = async (file: File | undefined) => {
    const cfg = config();
    if (!file || !cfg) return;
    stop();
    setError(null);
    setImporting(true);
    setSource('wav');
    setSnap(null);
    setLogs([{ t: 0, level: 'info', message: `Decoding recording "${file.name}" (${formatBytes(file.size)})…` }]);
    try {
      await decodeRecording(file, cfg, callbacks);
      setLogs((l) => [...l, { t: 0, level: 'info', message: 'Recording fully processed.' }]);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setImporting(false);
    }
  };

  const t = snap?.transfers[0] ?? null;
  const tones = snap?.detected?.kind === 'ofdm' ? [] : (snap?.toneFrequencies ?? []);

  return (
    <section className="panel">
      <h2>Receive</h2>
      {env.problems.map((p) => (
        <Notice kind="error" key={p}>
          {p}
        </Notice>
      ))}
      {!resolved.ok && <Notice kind="error">Receiver profile is invalid: {resolved.errors.join('; ')}</Notice>}

      <div className="buttons">
        <button className="primary" disabled={listening || importing || !resolved.ok || !env.getUserMedia} onClick={start}>
          Start listening
        </button>
        <button disabled={!listening} onClick={stop}>
          Stop listening
        </button>
        <button disabled={importing} onClick={() => wavInput.current?.click()}>
          {importing ? 'Decoding recording…' : 'Import recorded WAV'}
        </button>
        <button disabled={importing} onClick={reset} title="Forget all received packets">
          Reset
        </button>
        <input
          ref={wavInput}
          type="file"
          accept="audio/*,.wav"
          hidden
          onChange={(e) => {
            void importWav(e.target.files?.[0]);
            e.target.value = '';
          }}
        />
      </div>
      {error && <Notice kind="error">{error}</Notice>}

      <div className="stats">
        <Stat label="Microphone permission">{permission}</Stat>
        <Stat label="Source">{source === 'mic' ? (listening ? 'microphone (live)' : 'microphone (stopped)') : source === 'wav' ? 'imported recording' : '—'}</Stat>
        <Stat label="Sample rate">{snap ? `${snap.sampleRate} Hz` : mic ? `${mic.sampleRate} Hz` : '—'}</Stat>
        <Stat label="Detected link">
          {snap?.detected ? (
            <>
              <span className={`gen-badge gen-${snap.detected.generation.toLowerCase()}`}>{snap.detected.generation}</span> {snap.detected.modulation} ({snap.detected.profileName})
            </>
          ) : (
            '—'
          )}
        </Stat>
        <Stat label="Listening for">{snap ? (snap.listeningFor.length > 1 ? `${snap.listeningFor.length} physical layers (auto)` : snap.listeningFor[0]) : settings.receiveMode === 'auto' ? 'auto (all profiles)' : 'one profile'}</Stat>
        <Stat label="Synchronisation">{snap ? demodText(snap) : '—'}</Stat>
      </div>

      {mic && (
        <p className="small muted">
          {mic.label}: echo cancellation <b>{String(mic.applied.echoCancellation ?? 'unknown')}</b>, noise suppression{' '}
          <b>{String(mic.applied.noiseSuppression ?? 'unknown')}</b>, auto gain <b>{String(mic.applied.autoGainControl ?? 'unknown')}</b>
          {(mic.applied.echoCancellation || mic.applied.noiseSuppression || mic.applied.autoGainControl) && (
            <> — the browser ignored our request to disable some processing; decoding may be less reliable.</>
          )}
        </p>
      )}

      {files.map((f) => (
        <ReceivedFileCard key={f.transferId} file={f} />
      ))}

      <h3>Incoming transfer</h3>
      {!t ? (
        <p className="muted">No transfer detected yet. Start listening, then start transmission on the sending device.</p>
      ) : (
        <>
          <Progress
            value={t.packetCount ? t.received / Math.max(1, t.packetCount) : t.packetCount === 0 ? 1 : 0}
            label={t.packetCount !== null ? `${t.received} / ${t.packetCount} packets` : `${t.received} packets (total unknown until metadata arrives)`}
          />
          <div className="stats">
            <Stat label="Status">
              <span className={`status-${t.status}`}>{statusText(t)}</span>
            </Stat>
            <Stat label="Filename">{t.name ?? '(awaiting metadata)'}</Stat>
            <Stat label="Expected size">{t.fileSize !== null ? `${formatBytes(t.fileSize)} (${t.fileSize} B)` : '—'}</Stat>
            <Stat label="Transmitted payload">{t.payloadSize !== null ? `${formatBytes(t.payloadSize)} (${t.compression})` : '—'}</Stat>
            <Stat label="Received packets">{t.received}</Stat>
            <Stat label="Missing packets">{t.missing ?? '—'}</Stat>
            <Stat label="Corrupted frames">{t.corrupted}</Stat>
            <Stat label="Duplicates / rejected">
              {t.duplicates} / {t.rejected}
            </Stat>
            <Stat label="Measured payload throughput" title="Unique payload bits received / elapsed time since the first frame of this transfer">
              {t.throughputBps !== null ? `${t.throughputBps.toFixed(0)} bit/s` : '—'}
            </Stat>
            <Stat label="Elapsed">{formatDuration(t.lastTime - t.firstTime)}</Stat>
            <Stat label="Est. remaining (this pass)">{t.etaSeconds !== null ? formatDuration(t.etaSeconds) : '—'}</Stat>
            <Stat label="END marker seen">{t.endSeen ? 'yes' : 'no'}</Stat>
            <Stat label="Transfer ID">{t.transferId.toString(16).padStart(8, '0')}</Stat>
          </div>
          {t.missing !== null && t.missing > 0 && t.missingRanges && (
            <p className="small">
              Missing packet numbers: <code>{t.missingRanges}</code>
            </p>
          )}
          {t.endSeen && t.missing !== null && t.missing > 0 && (
            <Notice kind="warn">The sender finished a pass but {t.missing} packet(s) are missing. Ask the sender to repeat, or to resend the list above.</Notice>
          )}
          {snap && snap.transfers.length > 1 && <p className="small muted">{snap.transfers.length - 1} other transfer(s) also seen.</p>}
        </>
      )}

      <Diagnostics snap={snap} logs={logs} analyser={listening ? (receiverRef.current?.analyser ?? null) : null} tones={tones} />
      <BenchmarkLog title="Receiver measurements (verified transfers)" rows={records} columns={RX_COLUMNS} onClear={() => setRecords([])} filePrefix="afx-receiver-runs" />
    </section>
  );
}

export function ReceivedFileCard({ file }: { file: ReceivedFile & { url: string } }) {
  // Inert previews open immediately; PDFs (browser viewer) wait for an explicit click.
  const [open, setOpen] = useState(() => classify(file.bytes).kind !== 'pdf');
  return (
    <Notice kind="ok">
      Received and verified <strong>{file.name}</strong> ({formatBytes(file.bytes.length)}
      {file.compression ? `, sent as ${formatBytes(file.payloadSize)} ${compressionName(file.compression)}` : ''}) — SHA-256 <code className="hash">{file.sha256}</code>
      <div className="buttons">
        <button onClick={() => setOpen((o) => !o)}>{open ? 'Hide preview' : 'Preview'}</button>
        <a className="button primary" href={file.url} download={file.name}>
          Download
        </a>
      </div>
      {open && <FilePreview bytes={file.bytes} name={file.name} />}
    </Notice>
  );
}

export function Diagnostics({ snap, logs, analyser, tones }: { snap: EngineSnapshot | null; logs: LogEntry[]; analyser: AnalyserNode | null; tones: number[] }) {
  const logRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = logRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [logs]);
  const toneDb = snap?.demod ? snap.demod.toneEnergies.map((e) => 10 * Math.log10(Math.max(e, 1e-12))) : [];
  const lf = snap?.lastFrame;
  const total = snap ? snap.frames.valid + snap.frames.corrupt : 0;

  return (
    <details className="diagnostics" open>
      <summary>Engineering diagnostics</summary>
      <Spectrum analyser={analyser} tones={tones} />
      {snap && (
        <>
          <div className="stats">
            <Stat label="Input level (RMS / peak)">
              {fmtDb(snap.inputRmsDb)} / {fmtDb(snap.inputPeakDb)} FS
            </Stat>
            <Stat label="Sample rate">{snap.sampleRate} Hz{snap.ofdm && snap.sampleRate !== 48000 ? ' (OFDM path resampled to 48 kHz)' : ''}</Stat>
            <Stat label="Decoder processing load" title="Decoder CPU time / audio time over the last interval. Must stay below 100 % to keep up in real time.">
              {snap.processingLoad.toFixed(1)}%
            </Stat>
            <Stat label="Sync attempts">{snap.frames.preambles}</Stat>
            <Stat label="Valid frames">{snap.frames.valid}</Stat>
            <Stat label="Invalid frames">{snap.frames.corrupt}</Stat>
            <Stat label="Packet error rate" title="Invalid / (valid + invalid) frames that reached the frame decoder">
              {total ? `${((snap.frames.corrupt / total) * 100).toFixed(1)}%` : '—'}
            </Stat>
            <Stat label="Abandoned syncs (bad header)">{snap.frames.abandoned}</Stat>
            <Stat label="Bytes repaired by Reed–Solomon">{snap.frames.correctedBytes}</Stat>
            <Stat label="Raw modulation rate (detected link)">{snap.rawBitrate ? `${(snap.rawBitrate / 1000).toFixed(2)} kbit/s` : '—'}</Stat>
            <Stat label="Audio processed">{formatDuration(snap.streamSeconds)}</Stat>
          </div>
          {snap.ofdm && <OfdmDiagnostics ofdm={snap.ofdm} />}
          {snap.demod && (
            <details>
              <summary className="small"><span className="gen-badge gen-v1">V1</span> MFSK detector</summary>
              <div className="tonebars" title="Energy at each modulation tone (detector output)">
                {toneDb.map((d, i) => (
                  <div key={i} className="tonebar">
                    <div className="tonebar-fill" style={{ height: `${Math.max(0, Math.min(100, ((d + 100) / 100) * 100))}%` }} />
                    <span>{(snap.toneFrequencies[i] / 1000).toFixed(2)}k</span>
                  </div>
                ))}
              </div>
              <div className="stats">
                <Stat label="MFSK preamble correlation (recent max)">{snap.demod.recentPeakScore.toFixed(2)}</Stat>
                {lf && (
                  <>
                    <Stat label="Last frame">
                      {lf.type} {lf.ok ? 'ok' : 'rejected'}
                    </Stat>
                    <Stat label="Last frame tone contrast" title="Winning tone vs. other tones in its set; > 10 dB is comfortable">
                      {fmtDb(lf.contrastDb)}
                    </Stat>
                    <Stat label="Last frame symbol confidence">
                      {(lf.meanConfidence * 100).toFixed(0)}% ({lf.weakSymbols} weak)
                    </Stat>
                    <Stat label="Last frame timing drift" title="Total timing correction during the frame — indicates clock offset between devices">
                      {lf.timingCorrection.toFixed(1)} samples
                    </Stat>
                  </>
                )}
              </div>
            </details>
          )}
        </>
      )}
      <div className="log" ref={logRef}>
        {logs.map((l, i) => (
          <div key={i} className={`log-${l.level}`}>
            <span className="log-t">{l.t.toFixed(1)}s</span> {l.message}
          </div>
        ))}
      </div>
    </details>
  );
}
