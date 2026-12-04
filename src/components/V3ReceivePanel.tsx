import { Timeline } from './Timeline';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { checkEnvironment } from '../audio/environment';
import { MicReceiver, type MicInfo, type ReceivedFile, type SessionCallbacks } from '../audio/receiverSession';
import { PROFILES } from '../modem/profiles';
import { Q6_BANDS } from '../modem/quiet6/params';
import type { ReceiverSessionSnapshot } from '../protocol/session/receiverSession';
import { maxFileSize, type AppSettings } from '../settings';
import type { EngineSnapshot, LogEntry } from '../transfer/engine';
import { formatBytes, formatDuration } from '../utils/bytes';
import { Diagnostics, ReceivedFileCard } from './ReceivePanel';
import { Notice, Progress, Stat } from './ui';

const MAX_LOG = 400;

function connectionText(r: ReceiverSessionSnapshot | null, listening: boolean): string {
  if (!listening) return 'Not listening';
  switch (r?.state) {
    case undefined:
    case 'listening':
      return 'Waiting for a sender…';
    case 'connected':
      return 'Connected';
    case 'measuring':
      return 'Testing connection quality…';
    case 'replying':
      return 'Sending feedback to the sender…';
    case 'receiving':
      return 'Receiving file…';
    case 'complete':
      return 'Transfer complete — file verified';
    case 'cancelled':
      return 'The sender cancelled the transfer';
  }
}

export function V3ReceivePanel({ settings, onBusy }: { settings: AppSettings; onBusy: (b: boolean) => void }) {
  const env = useMemo(() => checkEnvironment(), []);
  const [listening, setListening] = useState(false);
  const [mic, setMic] = useState<MicInfo | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [snap, setSnap] = useState<EngineSnapshot | null>(null);
  const [sess, setSess] = useState<ReceiverSessionSnapshot | null>(null);
  const [logs, setLogs] = useState<LogEntry[]>([]);
  const [files, setFiles] = useState<Array<ReceivedFile & { url: string }>>([]);

  const callbacks: SessionCallbacks = useMemo(
    () => ({
      onSnapshot: setSnap,
      onLogs: (entries) => setLogs((l) => [...l, ...entries].slice(-MAX_LOG)),
      onFile: (f) => {
        const url = URL.createObjectURL(new Blob([f.bytes.buffer as ArrayBuffer], { type: 'application/octet-stream' }));
        setFiles((list) => (list.some((x) => x.transferId === f.transferId) ? list : [{ ...f, url }, ...list]));
      },
      onError: setError,
      onSession: (m) => setSess(m.receiver),
    }),
    [],
  );
  const micRef = useRef<MicReceiver | null>(null);
  micRef.current ??= new MicReceiver(callbacks);
  useEffect(() => () => micRef.current?.reset(), []);
  useEffect(() => onBusy(listening), [listening, onBusy]);

  const start = async () => {
    setError(null);
    try {
      const limit = maxFileSize(settings);
      const info = await micRef.current!.start(
        // V7: the audible receiver also decodes V6 quiet transfers (cheap: 3 kHz baseband), so
        // a receiver with Quiet transmission off still receives a quiet sender.
        { profiles: PROFILES, maxFileSize: limit, detectionThreshold: settings.detectionThreshold, quiet6: Q6_BANDS },
        { role: 'receiver', maxFileSize: limit, amplitude: settings.amplitude, turnaroundMs: settings.v3.turnaroundMs, timing: settings.v3.timing },
      );
      setMic(info);
      setListening(true);
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const stop = useCallback(() => {
    micRef.current?.stop();
    setListening(false);
  }, []);

  const t = (sess?.transferId != null ? snap?.transfers.find((x) => x.transferId === sess.transferId) : snap?.transfers[0]) ?? null;
  const tones = snap?.detected?.kind === 'ofdm' ? [] : (snap?.toneFrequencies ?? []);
  const rep = sess?.lastReport ?? null;

  return (
    <section className="panel">
      <h2>Receive</h2>
      {env.problems.map((p) => (
        <Notice kind="error" key={p}>
          {p}
        </Notice>
      ))}
      <div className="buttons">
        <button className="primary" disabled={listening || !env.getUserMedia} onClick={start}>
          Start listening
        </button>
        <button disabled={!listening} onClick={stop}>
          Stop listening
        </button>
      </div>
      <p className="small muted">
        This device listens with its microphone and answers the sender through its speaker (connection test, progress feedback and the final
        confirmation). Keep the volume up and the screen on.
      </p>
      {error && <Notice kind="error">{error}</Notice>}
      {mic && (mic.applied.echoCancellation || mic.applied.noiseSuppression || mic.applied.autoGainControl) && (
        <Notice kind="warn">The browser kept some microphone processing enabled (echo cancellation / noise suppression / auto gain). Transfers may be slower or less reliable.</Notice>
      )}

      <div className="stats">
        <Stat label="Connection">{connectionText(sess, listening)}</Stat>
        <Stat label="Calibration">{sess?.probeMeasured ? 'connection quality measured' : sess?.state === 'measuring' ? 'in progress…' : '—'}</Stat>
      </div>

      {files.map((f) => (
        <ReceivedFileCard key={f.transferId} file={f} />
      ))}

      {t && (
        <>
          <h3>Incoming file</h3>
          <Progress
            value={t.packetCount ? t.received / Math.max(1, t.packetCount) : 0}
            label={t.packetCount !== null ? `${t.received} / ${t.packetCount} packets` : `${t.received} packets (size not yet known)`}
          />
          <div className="stats">
            <Stat label="File">{t.name ?? '(waiting for file information)'}</Stat>
            <Stat label="Size">{t.fileSize !== null ? formatBytes(t.fileSize) : '—'}</Stat>
            <Stat label="Speed (measured)">{t.throughputBps !== null ? `${(t.throughputBps / 1000).toFixed(1)} kbit/s` : '—'}</Stat>
            <Stat label="Elapsed">{formatDuration(t.lastTime - t.firstTime)}</Stat>
            <Stat label="Recovery">{t.missing ? `${t.missing} packets still to recover` : t.status === 'verified' ? 'none needed' : '—'}</Stat>
            <Stat label="Verification">{t.status === 'verified' ? 'SHA-256 verified' : t.status === 'verifying' ? 'verifying…' : t.failure ? `failed: ${t.failure}` : 'pending'}</Stat>
          </div>
        </>
      )}

      <details className="diagnostics">
        <summary>Advanced: session and signal diagnostics</summary>
        {sess && (
          <div className="stats">
            <Stat label="Session state">{sess.state}</Stat>
            <Stat label="Session id">{sess.transferId !== null ? sess.transferId.toString(16) : '—'}</Stat>
            <Stat label="Reply link">
              {sess.replyLink}
              {sess.robustReplies ? ' (robust: sender did not hear OFDM replies)' : ''}
            </Stat>
            <Stat label="Replies sent / air time">
              {sess.repliesSent} / {(sess.controlTxMs / 1000).toFixed(1)} s
            </Stat>
            {rep && (
              <Stat label="Last channel measurement">
                {(rep.loHz / 1000).toFixed(1)}–{(rep.hiHz / 1000).toFixed(1)} kHz, SNR {rep.snrDb.toFixed(1)} dB, clock {rep.clockPpm.toFixed(0)} ppm
              </Stat>
            )}
          </div>
        )}
        {sess && (
          <div className="log">
            {sess.log.map((l, i) => (
              <div key={i}>{l.message}</div>
            ))}
          </div>
        )}
        {sess && <Timeline events={sess.timeline} side="receiver" filePrefix="afx" />}
        <Diagnostics snap={snap} logs={logs} analyser={listening ? (micRef.current?.analyser ?? null) : null} tones={tones} />
      </details>
    </section>
  );
}
