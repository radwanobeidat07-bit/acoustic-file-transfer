import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { checkEnvironment } from '../audio/environment';
import { MicReceiver, type ReceivedFile, type SessionCallbacks } from '../audio/receiverSession';
import { PROFILES } from '../modem/profiles';
import { Q6_BANDS } from '../modem/quiet6/params';
import type { LinkSnapshot, QueueItem } from '../protocol/link/node';
import { DEFAULT_DEVICE_NAME, sanitizeName } from '../protocol/link/identity';
import { maxFileSize, quietAmplitude, type AppSettings } from '../settings';
import type { LinkCommand } from '../workers/messages';
import { formatBytes } from '../utils/bytes';
import { APP_VERSION_LABEL } from '../version';
import { PreferenceSlider } from './PreferenceSlider';
import { ReceivedFileCard } from './ReceivePanel';
import { Notice, Progress, Stat } from './ui';

const STATE_LABEL: Record<string, string> = {
  available: 'Available',
  connecting: 'Connecting',
  connected: 'Connected',
  busy: 'Busy',
  unresponsive: 'Unresponsive',
  gone: 'No longer detected',
};

const QUEUE_LABEL: Record<QueueItem['state'], string> = {
  preparing: 'Preparing',
  pending: 'Waiting',
  offered: 'Offered',
  accepted: 'Accepted',
  sending: 'Sending',
  interrupted: 'Interrupted',
  complete: 'Delivered ✓',
  failed: 'Failed',
  declined: 'Declined',
  cancelled: 'Cancelled',
  skipped: 'Skipped',
};

const ago = (ms: number) => (ms < 1500 ? 'just now' : ms < 90000 ? `${Math.round(ms / 1000)} s ago` : `${Math.round(ms / 60000)} min ago`);
const sec = (ms: number | null | undefined) => (ms == null ? '—' : `${(ms / 1000).toFixed(2)} s`);
const median = (a: number[]) => (a.length ? [...a].sort((x, y) => x - y)[Math.floor(a.length / 2)] : null);

/**
 * V4 "Nearby devices": acoustic discovery, consent-based connections and a persistent
 * session with a multi-file queue. Optional: the direct Send/Receive tabs never use it.
 */
export function NearbyPanel({ settings, onSettings, onBusy }: { settings: AppSettings; onSettings: (s: AppSettings) => void; onBusy: (b: boolean) => void }) {
  const env = useMemo(() => checkEnvironment(), []);
  const [online, setOnline] = useState(false);
  const [snap, setSnap] = useState<LinkSnapshot | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [files, setFiles] = useState<Array<ReceivedFile & { url: string }>>([]);
  const [nameDraft, setNameDraft] = useState(settings.v4.deviceName || DEFAULT_DEVICE_NAME);
  const inputRef = useRef<HTMLInputElement>(null);

  const callbacks: SessionCallbacks = useMemo(
    () => ({
      onSnapshot: () => {},
      onLogs: () => {},
      onFile: (f) => {
        const url = URL.createObjectURL(new Blob([f.bytes.buffer as ArrayBuffer], { type: 'application/octet-stream' }));
        setFiles((list) => (list.some((x) => x.transferId === f.transferId) ? list : [{ ...f, url }, ...list]));
      },
      onError: setError,
      onLink: (m) => {
        setSnap(m.link);
        if (m.error) setError(m.error);
      },
    }),
    [],
  );
  const micRef = useRef<MicReceiver | null>(null);
  micRef.current ??= new MicReceiver(callbacks);
  useEffect(() => () => micRef.current?.reset(), []);
  useEffect(() => onBusy(online), [online, onBusy]);

  const cmd = useCallback((c: LinkCommand) => micRef.current?.linkCommand(c), []);
  const v4 = settings.v4;
  /** V7: quiet connected mode follows the Quiet transmission toggle (V6 modem). */
  const quiet = settings.v5.enabled && settings.v6.modem === 'v6';
  const name = sanitizeName(v4.deviceName || DEFAULT_DEVICE_NAME);

  /** Open the microphone and start the link layer (must run inside a user gesture). */
  const goOnline = async (discoverable: boolean): Promise<boolean> => {
    if (online) return true;
    setError(null);
    try {
      const limit = maxFileSize(settings);
      await micRef.current!.start(
        // V7 quiet sessions listen only in the quiet band (V6 receiver); audible sessions as V4.
        quiet ? { profiles: [], quiet6: Q6_BANDS, maxFileSize: limit, detectionThreshold: settings.detectionThreshold } : { profiles: PROFILES, maxFileSize: limit, detectionThreshold: settings.detectionThreshold },
        {
          role: 'link',
          name,
          discoverable,
          maxFileSize: limit,
          amplitude: quiet ? quietAmplitude(settings) : settings.amplitude,
          quiet,
          quietManualProfile: settings.v7.manualProfile ? settings.v6.profile : null,
          preference: settings.v3.preference,
          compression: settings.compression,
          turnaroundMs: settings.v3.turnaroundMs,
          timing: settings.v3.timing,
          reuseSession: v4.reuseSession,
        },
      );
      setOnline(true);
      return true;
    } catch (e) {
      setError((e as Error).message);
      return false;
    }
  };

  const goOffline = () => {
    if (snap?.session) cmd({ cmd: 'disconnect' });
    else cmd({ cmd: 'setDiscoverable', on: false });
    // Give a final DISCONNECT / UNAVAILABLE time to play, then release the microphone and speaker.
    setTimeout(() => {
      micRef.current?.reset();
      setOnline(false);
      setSnap(null);
    }, 1500);
  };

  const setDiscoverable = async (on: boolean) => {
    if (!online) {
      if (on) await goOnline(true);
      return;
    }
    cmd({ cmd: 'setDiscoverable', on });
  };

  const findDevices = async () => {
    if (!(await goOnline(snap?.me.discoverable ?? false))) return;
    cmd({ cmd: 'scan' }); // ordered after the worker's session-init
  };

  const commitName = () => {
    const n = sanitizeName(nameDraft);
    setNameDraft(n);
    onSettings({ ...settings, v4: { ...v4, deviceName: n } });
    cmd({ cmd: 'setName', name: n });
  };

  const sendFiles = async (list: FileList | null) => {
    if (!list || !list.length) return;
    const limit = maxFileSize(settings);
    const out: Array<{ name: string; mime: string; bytes: Uint8Array }> = [];
    for (const f of Array.from(list)) {
      if (f.size > limit) {
        setError(`${f.name} is ${formatBytes(f.size)}; the limit is ${formatBytes(limit)} (Advanced settings).`);
        continue;
      }
      out.push({ name: f.name, mime: f.type, bytes: new Uint8Array(await f.arrayBuffer()) });
    }
    if (out.length) cmd({ cmd: 'enqueue', files: out });
    if (inputRef.current) inputRef.current.value = '';
  };

  const exportDiagnostics = () => {
    if (!snap) return;
    // Engineering report: protocol events and measurements only — never file contents.
    const report = {
      app: APP_VERSION_LABEL,
      exportedAt: new Date().toISOString(),
      note: 'Simulated or physical status is not inferred here: these are this device’s own measured events.',
      state: snap.state,
      session: snap.session,
      metrics: snap.metrics,
      scheduler: snap.scheduler,
      queue: snap.queue.map(({ name, size, state, strategy, cacheUsed, escalated, confirmedMs, setupMs, firstInSession, sha256 }) => ({ name, size, state, strategy, cacheUsed, escalated, confirmedMs, setupMs, firstInSession, sha256 })),
      incoming: snap.incoming.map(({ name, size, state, sha256 }) => ({ name, size, state, sha256 })),
      timeline: snap.timeline,
      log: snap.log,
    };
    const url = URL.createObjectURL(new Blob([JSON.stringify(report, null, 2)], { type: 'application/json' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = `afx-v4-diagnostics-${Date.now()}.json`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
  };

  const s = snap;
  const sess = s?.session ?? null;
  const queue = s?.queue ?? [];
  const totalBytes = queue.filter((q) => !['declined', 'skipped'].includes(q.state)).reduce((a, q) => a + q.size, 0);
  const doneBytes = queue.reduce((a, q) => a + (q.state === 'complete' ? q.size : q.state === 'sending' ? Math.min(q.size, q.ackedBytes) : 0), 0);
  const scanning = !!s?.scanning;
  const transferring = s?.channel !== 'free' && !!s;

  return (
    <section className="panel">
      <h2>
        Nearby devices <span className="muted small">V4 · optional — direct Send/Receive work without it</span>
      </h2>
      <p className="small">
        {quiet ? (
          <>Mode: <strong>quiet</strong> — discovery, connection, offers, confirmations and files all use the V6 quiet band (18.5–20 kHz); nothing audible is played. Both devices need Quiet transmission on.</>
        ) : (
          <>Mode: <strong>audible</strong> (V4 control band and V3 transfers). Turn Quiet transmission on for a quiet session.</>
        )}
        {online ? ' Go offline to change the mode.' : ''}
      </p>
      {env.problems.map((p) => (
        <Notice kind="error" key={p}>
          {p}
        </Notice>
      ))}
      {online && <p className="mic-on small">● Microphone on — this device is listening for nearby devices. Use “Go offline” to release it.</p>}

      {/* ---------------------------------------------------------- this device */}
      <h3>This device</h3>
      <div className="grid2">
        <label>
          Device name (shown to nearby devices)
          <input value={nameDraft} maxLength={40} onChange={(e) => setNameDraft(e.target.value)} onBlur={commitName} onKeyDown={(e) => e.key === 'Enter' && commitName()} />
        </label>
        <label className="inline">
          <input type="checkbox" checked={!!s?.me.discoverable} disabled={!env.getUserMedia} onChange={(e) => void setDiscoverable(e.target.checked)} /> Discoverable (answer scans and
          connection requests)
        </label>
      </div>
      <div className="stats">
        <Stat label="Status">{s ? s.statusText : 'Offline'}</Stat>
        {s && (
          <Stat label="Temporary id" title="Random, rotated after each session; not a hardware identifier">
            {s.me.id}
          </Stat>
        )}
      </div>
      <div className="buttons">
        <button className="primary" disabled={scanning || transferring || !env.getUserMedia} onClick={() => void findDevices()}>
          Find devices
        </button>
        <button disabled={!scanning} onClick={() => cmd({ cmd: 'stopScan' })}>
          Stop discovery
        </button>
        <button disabled={!online} onClick={goOffline}>
          Go offline
        </button>
      </div>
      {error && <Notice kind="error">{error}</Notice>}

      {/* ---------------------------------------------------------- prompts */}
      {s?.incomingRequest && (
        <Notice kind="warn">
          <strong>“{s.incomingRequest.name}”</strong> wants to connect ({Math.ceil(s.incomingRequest.expiresInMs / 1000)} s left). Device names are not verified — anyone nearby can
          use any name.{' '}
          <span className="buttons">
            <button className="primary" onClick={() => cmd({ cmd: 'accept' })}>
              Accept
            </button>
            <button onClick={() => cmd({ cmd: 'decline' })}>Decline</button>
          </span>
        </Notice>
      )}
      {s?.outgoingRequest && (
        <Notice kind="info">
          Waiting for “{s.outgoingRequest.name}” to accept (attempt {s.outgoingRequest.attempt}/{s.outgoingRequest.maxAttempts})…{' '}
          <button onClick={() => cmd({ cmd: 'cancelConnect' })}>Cancel</button>
        </Notice>
      )}

      {/* ---------------------------------------------------------- nearby list */}
      {!sess && (
        <>
          <h3>Nearby devices {scanning && <span className="muted small">— listening (round {s?.scanning?.round}/{s?.scanning?.maxRounds})…</span>}</h3>
          {s && s.nearby.length === 0 && !scanning && <p className="muted small">No devices found yet. The other device must have “Discoverable” switched on.</p>}
          {s && s.nearby.length > 0 && (
            <table className="devices">
              <thead>
                <tr>
                  <th>Name</th>
                  <th>Availability</th>
                  <th title="Measured SNR of its last message — not a distance">Signal quality</th>
                  <th>Last heard</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {s.nearby.map((d) => (
                  <tr key={d.rawId}>
                    <td>
                      {d.name}
                      {d.duplicateName && <span className="muted small"> (same name as another device · {d.id})</span>}
                    </td>
                    <td>{d.idConflict ? 'Identifier conflict — scan again' : STATE_LABEL[d.state]}</td>
                    <td>{d.signal ? `${d.signal.snrDb.toFixed(0)} dB SNR` : '—'}</td>
                    <td>{ago(d.ageMs)}</td>
                    <td>
                      <button disabled={!!s.outgoingRequest || d.idConflict || d.state === 'gone'} onClick={() => cmd({ cmd: 'connect', id: d.rawId })}>
                        Connect
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </>
      )}

      {/* ---------------------------------------------------------- session */}
      {sess && s && (
        <>
          <h3>Connected to “{sess.peerName}”</h3>
          <div className="stats">
            <Stat label="Session">{s.statusText}</Stat>
            <Stat label="Last heard" title="A logical session does not prove the other device is listening right now">
              {ago(sess.lastHeardAgoMs)}
            </Stat>
            <Stat label="Files sent / received">
              {sess.stats.filesOut} / {sess.stats.filesIn}
            </Stat>
          </div>
          {s.state === 'interrupted' && (
            <Notice kind="warn">
              The other device did not answer. Progress is kept.{' '}
              <span className="buttons">
                <button onClick={() => cmd({ cmd: 'retryRecovery' })}>Try again</button>
                <button onClick={() => cmd({ cmd: 'disconnect' })}>Disconnect</button>
              </span>
            </Notice>
          )}
          {s.state === 'reconnecting' && (
            <Notice kind="info">
              Checking whether “{sess.peerName}” is still listening… <button onClick={() => cmd({ cmd: 'cancelRecovery' })}>Stop</button>
            </Notice>
          )}

          {s.incomingOffer && (
            <Notice kind="warn">
              “{sess.peerName}” wants to send {s.incomingOffer.files.length} file(s), {formatBytes(s.incomingOffer.totalBytes)}:
              <ul className="small">
                {s.incomingOffer.files.map((f) => (
                  <li key={f.transferId}>
                    {f.name} ({formatBytes(f.size)})
                  </li>
                ))}
              </ul>
              Files are only offered for download, never opened automatically.{' '}
              <span className="buttons">
                <button className="primary" onClick={() => cmd({ cmd: 'acceptOffer' })}>
                  Accept these files
                </button>
                <button onClick={() => cmd({ cmd: 'declineOffer' })}>Decline</button>
              </span>
            </Notice>
          )}

          <div className="row wrap">
            <PreferenceSlider
              value={settings.v3.preference}
              onChange={(v) => {
                onSettings({ ...settings, v3: { ...settings.v3, preference: v } });
                cmd({ cmd: 'preference', value: v });
              }}
            />
            <div className="buttons">
              <input ref={inputRef} type="file" multiple hidden onChange={(e) => void sendFiles(e.target.files)} />
              <button className="primary" onClick={() => inputRef.current?.click()}>
                Send files…
              </button>
              <button disabled={s.channel !== 'free'} onClick={() => cmd({ cmd: 'check' })}>
                Check connection
              </button>
              <button onClick={() => cmd({ cmd: 'disconnect' })}>Disconnect</button>
            </div>
          </div>
        </>
      )}

      {queue.length > 0 && s && (
        <>
          <h3>Outgoing files</h3>
          <Progress value={totalBytes ? doneBytes / totalBytes : 0} label={`${formatBytes(doneBytes)} / ${formatBytes(totalBytes)} confirmed by the receiver`} />
          <table className="queue">
            <tbody>
              {queue.map((q) => (
                <tr key={q.qid}>
                  <td>{q.name}</td>
                  <td>{formatBytes(q.size)}</td>
                  <td title={q.detail}>
                    {QUEUE_LABEL[q.state]}
                    {q.state === 'sending' && q.packetCount ? ` ${q.acked}/${q.packetCount}` : ''}
                    {q.state === 'complete' && q.confirmedMs != null ? ` in ${sec(q.confirmedMs)}` : ''}
                  </td>
                  <td className="buttons">
                    {q.state === 'sending' && <button onClick={() => cmd({ cmd: 'cancelActive' })}>Cancel</button>}
                    {['pending', 'accepted', 'offered', 'complete', 'failed', 'declined', 'cancelled', 'skipped'].includes(q.state) && (
                      <button onClick={() => cmd({ cmd: 'remove', qid: q.qid })}>{q.state === 'accepted' || q.state === 'offered' ? 'Skip' : 'Remove'}</button>
                    )}
                    {['failed', 'cancelled', 'declined', 'interrupted', 'skipped'].includes(q.state) && sess && <button onClick={() => cmd({ cmd: 'retry', qid: q.qid })}>Retry</button>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {queue.some((q) => ['pending', 'offered', 'accepted', 'sending'].includes(q.state)) && <button onClick={() => cmd({ cmd: 'cancelQueue' })}>Cancel remaining files</button>}
        </>
      )}

      {s && s.incoming.length > 0 && (
        <>
          <h3>Incoming files</h3>
          <table className="queue">
            <tbody>
              {s.incoming.map((x) => (
                <tr key={x.transferId}>
                  <td>{x.name}</td>
                  <td>{formatBytes(x.size)}</td>
                  <td>{x.state === 'receiving' ? `Receiving ${x.received}/${x.packetCount || '?'}` : x.state === 'verified' ? 'Verified ✓' : x.state}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </>
      )}
      {files.map((f) => (
        <ReceivedFileCard key={f.transferId} file={f} />
      ))}

      <p className="small muted">
        Discovery, connection requests and files travel only as sound. Nothing is encrypted or authenticated: anyone within earshot can hear
        transfers and can advertise any name. Connecting does not allow files in — each batch must be accepted.
      </p>

      {/* ---------------------------------------------------------- diagnostics */}
      {s && (
        <details className="diagnostics">
          <summary>Advanced: discovery and session diagnostics</summary>
          <div className="stats">
            <Stat label="Scans / rounds">
              {s.metrics.discoveryScans} / {s.metrics.discoveryRounds}
            </Stat>
            <Stat label="Scan duration (median, measured)">{sec(median(s.metrics.discoveryDurationsMs))}</Stat>
            <Stat label="Discovery air time (requests / responses)">
              {sec(s.metrics.discoveryRequestAirMs)} / {sec(s.metrics.discoveryResponseAirMs)}
            </Stat>
            <Stat label="Responses heard / collision evidence" title="Collision evidence: preambles in a response window that did not decode">
              {s.metrics.discoveryResponsesHeard} / {s.metrics.collisionEvidence}
            </Stat>
            <Stat label="Connect duration (median, measured)">{sec(median(s.metrics.connectDurationsMs))}</Stat>
            <Stat label="Capability exchange air time">{sec(s.metrics.capabilityExchangeAirMs)}</Stat>
            <Stat label="Session reuse events / cache hits / invalidations">
              {s.metrics.sessionReuseEvents} / {s.metrics.cacheHits} / {s.metrics.cacheInvalidations}
            </Stat>
            <Stat label="Reconnections (median, measured)">
              {s.metrics.reconnectDurationsMs.length} ({sec(median(s.metrics.reconnectDurationsMs))})
            </Stat>
            <Stat label="Link control frames / air time">
              {s.metrics.linkControlFrames} / {sec(s.metrics.linkControlAirMs)}
            </Stat>
            <Stat label="Batch durations (median, measured)">{sec(median(s.metrics.queueDurationsMs))}</Stat>
            <Stat label="Channel scheduler (played / dropped / max queue)">
              {s.scheduler.played} / {s.scheduler.dropped} / {s.scheduler.maxQueue}
            </Stat>
            {sess && (
              <Stat label="Session cache">
                {sess.cacheValid ? 'valid' : 'none'}
                {sess.robustControl ? ', robust control link' : ''}
                {sess.turnaroundEstimateMs != null ? `, round trip ${sec(sess.turnaroundEstimateMs)}` : ''}
              </Stat>
            )}
          </div>
          {queue.some((q) => q.confirmedMs != null) && (
            <table className="queue small">
              <thead>
                <tr>
                  <th>File</th>
                  <th>First in session</th>
                  <th>Strategy</th>
                  <th>Cached config</th>
                  <th>Setup</th>
                  <th>Receiver-confirmed</th>
                </tr>
              </thead>
              <tbody>
                {queue
                  .filter((q) => q.confirmedMs != null)
                  .map((q) => (
                    <tr key={q.qid}>
                      <td>{q.name}</td>
                      <td>{q.firstInSession ? 'yes' : 'no'}</td>
                      <td>
                        {q.strategy}
                        {q.escalated ? ' (escalated)' : ''}
                      </td>
                      <td>{q.cacheUsed ? 'yes' : 'no'}</td>
                      <td>{sec(q.setupMs)}</td>
                      <td>{sec(q.confirmedMs)}</td>
                    </tr>
                  ))}
              </tbody>
            </table>
          )}
          <div className="buttons">
            <button onClick={exportDiagnostics}>Export diagnostics (JSON, no file contents)</button>
            <button disabled={!online || transferring} onClick={() => cmd({ cmd: 'announce' })} title="Passive discovery is off by default (docs/V4.md)">
              Announce once
            </button>
          </div>
          <div className="log">
            {s.timeline
              .slice()
              .reverse()
              .map((e, i) => (
                <div key={i}>
                  {(e.t / 1000).toFixed(2)} s · {e.event}
                  {e.detail ? ` — ${e.detail}` : ''}
                  {e.airMs != null ? ` (${Math.round(e.airMs)} ms air${e.link ? `, ${e.link}` : ''})` : ''}
                </div>
              ))}
          </div>
        </details>
      )}
    </section>
  );
}
