import { useEffect, useMemo, useRef, useState } from 'react';
import { AcousticPlayer, type PlaybackProgress, type StreamPlayback } from '../audio/player';
import { MicReceiver, type MicInfo } from '../audio/receiverSession';
import { Q6_CONTROL_BAND } from '../modem/quiet6/control';
import type { Q6Burst } from '../modem/quiet6/plan';
import { decodeRepairMessage } from '../v71/repairMessages';
import { RepairSender, type RepairSenderSnapshot } from '../v71/repairSender';
import { describePlan } from '../v71/strategy';
import { copyText, micLine, micProcessingOn, senderReport } from '../v71/report';
import { noteFirstPass, recentObservation, speedShouldSuggestAutomatic, type ChannelObservation } from '../v71/channelMemory';
import { learnedObservation, recordOutcome } from '../platform/profiles';
import { platform } from '../platform/runtime';
import { APP_VERSION, BUILD_ID } from '../version';
import { encodeWav } from '../audio/wav';
import { analyzeWaveform, type WaveformAnalysis } from '../modem/quiet/spectrum';
import { bandEdges, infoBitrate, rawBitrate } from '../modem/quiet6/params';
import { Q6Plan, renderQ6, renderQ6ToSamples } from '../modem/quiet6/plan';
import { maxFileSize, q71SendDecision, quietAmplitude, QUIET_MAX_AMPLITUDE, type AppSettings } from '../settings';
import { PreferenceSlider } from './PreferenceSlider';
import { benchName, benchPayload } from '../utils/benchmark';
import { formatBytes, formatDuration, parseRanges, toHex } from '../utils/bytes';
import { AnalysisStats, QUIET_DESCRIPTION, QuietSafetyNote, SpectrumChart } from './QuietCommon';
import { Notice, Progress } from './ui';
import { useDeveloperMode } from '../useDeveloperMode';
import { useSecurity } from '../security/useSecurity';
import { sealFile, type SealResult } from '../security/envelope';
import { SEALED_MIME, sealedMetaName } from '../security/names';
import { acceptForSealed, verifyRepair } from '../security/controlAuth';

type Status = 'idle' | 'playing' | 'finished' | 'stopped';

/**
 * Direct quiet sender. V7.1: the preference chooses the V6 profile and, for files of
 * several packets, recovery packets (any K of K + R rebuild a group) and — if the sender
 * may use its microphone — the hybrid repair loop (the receiver answers each pass with
 * DONE or with how many packets it still needs; only that many NEW recovery packets are
 * sent). One-burst files keep the unchanged V6 transmission (Reliability sends it twice).
 */
/** V8: one sender state; playback ending is never shown as delivery. */
function senderState(status: string, repair: RepairSenderSnapshot | null, feedback: boolean): { text: string; detail?: string; kind: 'ready' | 'problem' | 'busy' | 'idle' } | null {
  if (repair) {
    // V8.1: one phase from the sender's state machine (never inferred from playback ending).
    switch (repair.phase) {
      case 'transmitting':
        return { text: 'Transmitting', kind: 'busy' };
      case 'listening':
        return { text: 'Listening for the receiver', detail: 'the data has been played; waiting for “done” or what is missing', kind: 'busy' };
      case 'repair-requested':
        return { text: 'Repair requested', detail: 'the receiver asked for missing data', kind: 'busy' };
      case 'repairing':
        return { text: 'Repairing missing data', detail: repair.lastRepairMode ? `recovery packets in ${repair.lastRepairMode}` : undefined, kind: 'busy' };
      case 'awaiting-confirmation':
        return { text: 'Awaiting confirmation', detail: 'playback finished; the receiver’s confirmation has not been heard yet', kind: 'busy' };
      case 'delivered':
        return { text: 'Delivered successfully', detail: 'quiet completion acknowledgement received', kind: 'ready' };
      case 'unconfirmed':
        return { text: 'Transmission finished — delivery unconfirmed', detail: 'no confirmation was heard; the receiving device shows whether it has the file', kind: 'idle' };
      case 'failed':
        return { text: 'Transfer failed', detail: repair.status, kind: 'problem' };
      case 'cancelled':
        return { text: 'Stopped', kind: 'idle' };
    }
  }
  if (status === 'playing') return { text: 'Transmitting', kind: 'busy' };
  if (status === 'finished') return { text: 'Transmission finished — delivery unconfirmed', detail: feedback ? 'no confirmation' : 'one-way transfer: only the receiving device can confirm the file', kind: 'idle' };
  return null;
}

export function QuietSendV6({ settings, onSettings, onBusy }: { settings: AppSettings; onSettings: (s: AppSettings) => void; onBusy: (b: boolean) => void }) {
  const dev = useDeveloperMode();
  const [file, setFile] = useState<File | null>(null);
  const [plan, setPlan] = useState<Q6Plan | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState<Status>('idle');
  const [progress, setProgress] = useState<PlaybackProgress | null>(null);
  const [passes, setPasses] = useState(0);
  const [selection, setSelection] = useState('');
  const [oneWayPlayback, setOneWayPlayback] = useState<StreamPlayback | null>(null);
  const [repair, setRepair] = useState<RepairSenderSnapshot | null>(null);
  const [micNote, setMicNote] = useState<string | null>(null);
  const [senderMic, setSenderMic] = useState<MicInfo | null>(null);
  const [copied, setCopied] = useState<string | null>(null);
  const playerRef = useRef<AcousticPlayer | null>(null);
  const senderRef = useRef<RepairSender | null>(null);
  const sentRef = useRef<{ plan: Q6Plan; originalBytes: number; preference: string; peerName?: string } | null>(null);
  const micRef = useRef<MicReceiver | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  // V8: optional encryption for a paired device ('' = not encrypted).
  const security = useSecurity();
  const [encryptTo, setEncryptTo] = useState('');
  const [sealed, setSealed] = useState<(SealResult & { to: string; file: File }) | null>(null);
  const peer = security.trusted.find((d) => d.id === encryptTo) ?? null;
  useEffect(() => {
    if (encryptTo && !peer) setEncryptTo(''); // the device was removed: the selector shows "not encrypted" again, visibly
  }, [encryptTo, peer]);
  useEffect(() => {
    let cancelled = false;
    setSealed(null);
    if (!file || !peer) return;
    (async () => {
      try {
        if (file.size > limitRef.current) return;
        const me = await security.ensureIdentity();
        const r = await sealFile(me, peer, { bytes: new Uint8Array(await file.arrayBuffer()), name: file.name, mime: file.type || 'application/octet-stream' });
        if (!cancelled) setSealed({ ...r, to: peer.id, file });
      } catch (e) {
        if (!cancelled) setError(`Encryption failed: ${(e as Error).message}. Nothing will be sent unencrypted unless you choose “Not encrypted”.`);
      }
    })();
    return () => { cancelled = true; };
  }, [file, peer?.id]);

  // V7.2: evidence from the last transfer on this channel (memory only, this page session).
  // V27: in-memory V7.2 evidence first; otherwise this device's learned profile for the recipient.
  const [observation, setObservation] = useState<ChannelObservation | null>(() => recentObservation(performance.now()) ?? learnedObservation('any', Date.now(), performance.now()));
  useEffect(() => {
    if (recentObservation(performance.now())) return;
    setObservation(learnedObservation(peer?.id ?? 'any', Date.now(), performance.now()));
  }, [peer?.id]);
  const sendSize = peer ? sealed?.envelope.length : file?.size;
  const resolved = q71SendDecision(settings, sendSize, 48000, observation);
  const decision = resolved.decision;
  const profile = resolved.ok ? decision.profile : null;
  const amplitude = quietAmplitude(settings);
  const limit = maxFileSize(settings);
  const limitRef = useRef(limit);
  limitRef.current = limit;
  const busy = status === 'playing';

  useEffect(() => {
    let cancelled = false;
    setPlan(null);
    setPasses(0);
    if (!file || !profile) return;
    if (peer && (sealed?.to !== peer.id || sealed.file !== file || !security.identity)) return; // wait for this file's envelope: never plan the plaintext
    setError(null);
    (async () => {
      try {
        if (file.size > limit) throw new Error(`File is ${formatBytes(file.size)}; the limit is ${formatBytes(limit)}.`);
        // An encryption target chosen ⇒ only the envelope may be planned (never a silent downgrade).
        const content = peer
          ? { name: sealedMetaName(security.identity!.id), mime: SEALED_MIME, bytes: sealed!.envelope }
          : { name: file.name, mime: file.type, bytes: new Uint8Array(await file.arrayBuffer()) };
        const p = await Q6Plan.create(content, { profile, maxFileSize: limit, compression: settings.compression, protection: decision.protection, repeatSingle: decision.repeatSingle, packetSizeForPayload: decision.packetSizeForPayload });
        if (!cancelled) setPlan(p);
      } catch (e) {
        if (!cancelled) setError((e as Error).message);
      }
    })();
    return () => { cancelled = true; };
  }, [file, profile?.key, limit, settings.compression, JSON.stringify(decision.protection), decision.repeatSingle, settings.v7.coordination, peer?.id, sealed, security.identity?.id]);

  const releaseMic = () => {
    micRef.current?.reset();
    micRef.current = null;
  };
  useEffect(() => () => { senderRef.current?.cancel(); playerRef.current?.stop(); releaseMic(); }, []);
  useEffect(() => onBusy(busy), [busy, onBusy]);

  const full = useMemo(() => plan?.bursts() ?? [], [plan]);
  const estimate = useMemo(() => {
    if (!plan) return null;
    const seconds = plan.airtime(full);
    return { seconds, bursts: full.length };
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
    setRepair(null);
    setOneWayPlayback(null);
  };

  const prepare = (bursts: Q6Burst[]) => (sr: number) => {
    const r = q71SendDecision(settings, plan!.info.originalSize, sr, observation);
    if (!r.ok) throw new Error(`${r.errors.join('; ')}. Choose another V6 profile — Quiet Mode never switches band or to audible transmission on its own.`);
    return { units: renderQ6(plan!, bursts, sr, amplitude), duration: plan!.airtime(bursts), total: bursts.length };
  };

  /** One-way pass (V6 path; with recovery packets when the plan is protected). */
  /** Encryption chosen but the plan is not an envelope: refuse (never a silent downgrade). */
  const downgrade = () => !!peer && plan?.info.mime !== SEALED_MIME;
  const play = async (packets?: number[]) => {
    if (!plan) return;
    if (downgrade()) return setError('Not sent: encryption is selected but the file is not encrypted yet. Wait for “Encrypted for …”, or choose “Not encrypted”.');
    setError(null);
    setRepair(null);
    setOneWayPlayback(null);
    setProgress(null);
    setStatus('playing');
    platform.noteSent(plan.info.tid, plan.info.sha256, file?.name ?? plan.info.name);
    const bursts = plan.bursts(packets);
    try {
      await (playerRef.current ??= new AcousticPlayer()).playStream({
        prepare: prepare(bursts),
        onProgress: setProgress,
        onPlayback: setOneWayPlayback,
        onEnded: (completed) => { if (completed) { setStatus('finished'); setPasses((n) => n + 1); } },
      });
    } catch (e) {
      setStatus('idle');
      setError((e as Error).message);
    }
  };

  /** V7.1 hybrid recovery: passes through the speaker, repair requests through the microphone. */
  const playWithRepair = () => {
    if (!plan) return;
    setError(null);
    const pressedAt = performance.now();
    setMicNote(null);
    setSenderMic(null);
    setOneWayPlayback(null);
    setProgress(null);
    const player = (playerRef.current ??= new AcousticPlayer());
    const sealedPeer = peer && sealed?.to === peer.id && sealed.file === file ? peer : null;
    if (peer && !sealedPeer) return; // never transmit while the encryption target and the plan disagree
    setStatus('playing');
    let first = true;
    let terminalReported = false;
    sentRef.current = { plan, originalBytes: file?.size ?? plan.info.originalSize, preference: settings.v3.preference, peerName: sealedPeer?.name };
    platform.noteSent(plan.info.tid, plan.info.sha256, file?.name ?? plan.info.name);
    const sender = new RepairSender({
      plan,
      pressedAt,
      v82: settings.v7.coordination === 'v82',
      authenticated: !!sealedPeer,
      v81: settings.v7.coordination !== 'v8',
      io: {
        abort: () => player.stop(),
        now: () => performance.now(),
        setTimer: (ms, cb) => window.setTimeout(cb, ms),
        clearTimer: (id) => window.clearTimeout(id),
        play: (bursts) =>
          new Promise((resolve, reject) => {
            const keep = !first;
            first = false;
            player.playStream({
              prepare: prepare(bursts),
              onProgress: setProgress,
              onPlayback: resolve,
              onEnded: () => {},
              isControl: (index) => index < 0 ? bursts.every((b) => b.kind === 'trailer') : bursts[index]?.kind === 'trailer',
              keepContext: keep,
            }).catch(reject);
          }),
      },
      onUpdate: () => {
        const snap = sender.snapshot();
        setRepair(snap);
        if (!terminalReported && ['confirmed', 'unconfirmed', 'failed', 'cancelled'].includes(snap.state)) {
          terminalReported = true;
          releaseMic();
          player.stop();
          if (snap.firstPassLoss !== null) {
            const o = { t: performance.now(), modeId: plan.profile.mode.id, loss: snap.firstPassLoss };
            noteFirstPass(o);
            setObservation(o);
          }
          // V27: remember the outcome for this recipient (multi-packet transfers only carry loss evidence).
          if (snap.state === 'confirmed' || snap.state === 'unconfirmed') {
            recordOutcome({ peer: sealedPeer?.id ?? 'any', modeId: plan.profile.mode.id, firstPassLoss: snap.firstPassLoss, result: snap.state, durationMs: snap.timing.confirmedMs, now: Date.now() });
          }
          if (snap.state !== 'cancelled') { setStatus('finished'); setPasses((n) => n + 1); }
        }
      },
    });
    senderRef.current?.cancel();
    senderRef.current = sender;
    setRepair(sender.snapshot());
    // Listen for the receiver's answers on the quiet control band (own playback is ignored: acceptData false).
    releaseMic();
    const mic = new MicReceiver({
      onSnapshot: () => {},
      onLogs: () => {},
      onFile: () => {},
      onError: (m) => { sender.noteMicrophone(m); setMicNote(`Microphone: ${m}`); },
      onAudioState: (h) => sender.noteMicrophone(h.state),
      onQ6Control: (tid, payload, seq) => {
        if (tid !== sender.transferId) { sender.noteRejectedFeedback('different transfer ID'); return; }
        if (sealedPeer) {
          // V8: encrypted transfer — only authenticated answers count (a plain "need … + description" excepted).
          const v = verifyRepair(payload, sealedPeer.controlKey, tid, plan.info.sha256);
          if (v && (settings.v7.coordination === 'v82' ? v.authenticated : acceptForSealed(v))) {
            sender.handle(v.message, seq);
            return;
          }
          sender.noteRejectedFeedback('secure feedback authentication rejected');
          if (v && !v.authenticated) setMicNote(`Ignored an unauthenticated “${v.message.type}” answer (this transfer only accepts answers from ${sealedPeer.name}).`);
          return;
        }
        const m = decodeRepairMessage(payload);
        if (m) sender.handle(m, seq);
        else sender.noteRejectedFeedback('unsupported feedback format');
      },
      onQ6Undecoded: (stage) => sender.noteUndecoded(stage),
      onQ6Sync: () => sender.noteActivity(),
    });
    micRef.current = mic;
    mic
      // V9.4: answers may arrive on the receiver's validated return profile, so the sender listens on
      // every control band the platform listens on (the main quiet band first, as before).
      .start({ profiles: [], maxFileSize: limit, detectionThreshold: settings.detectionThreshold, acceptData: false, quiet6: [Q6_CONTROL_BAND, ...platform.listenBands().filter((b) => b.key !== Q6_CONTROL_BAND.key)], q6Threshold: settings.v6.threshold }, undefined, { deviceId: platform.linkPrefs.inputDeviceId })
      .then((info) => { if (micRef.current === mic) setSenderMic(info); })
      .catch((e) => {
        if (micRef.current !== mic) return;
        sender.noteMicrophone(`unavailable: ${(e as Error).message}`, true);
        setMicNote(`Microphone unavailable: ${(e as Error).message}. Delivery confirmation requires microphone audio.`);
      });
    try {
      sender.start();
    } catch (e) {
      setStatus('idle');
      setError((e as Error).message);
    }
  };

  const start = () => (downgrade() ? void play() : plan && !plan.single && plan.layout && decision.feedback ? playWithRepair() : play());
  const stop = () => {
    senderRef.current?.cancel();
    playerRef.current?.stop();
    releaseMic();
    setStatus('stopped');
  };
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

  const sent = sentRef.current;
  const done = progress && status === 'playing' ? Math.min(1, progress.elapsed / Math.max(0.001, progress.duration)) : status === 'finished' ? 1 : 0;
  const e = profile ? bandEdges(profile.band) : null;

  return (
    <section className="panel">
      {dev && <h2>Send quietly</h2>}
      {dev ? (
        <Notice kind="info">
          {QUIET_DESCRIPTION} Direct transfer: no discovery, connection or handshake — the receiver only needs to be listening. One-way: the
          sender cannot know whether the file arrived; the receiving device verifies the SHA-256 (for a confirmed delivery, use Nearby devices).
        </Notice>
      ) : <p className="small muted">The other device only needs to be on Transfer → Receive, listening. No pairing or connection needed.</p>}
      <PreferenceSlider value={settings.v3.preference} disabled={busy} onChange={(v) => onSettings({ ...settings, v3: { ...settings.v3, preference: v } })} />
      <QuietSafetyNote short={!dev} />
      {!resolved.ok && <Notice kind="error">This V6 profile cannot be used: {resolved.errors.join('; ')}. Choose another one — Quiet Mode never switches to audible transmission on its own.</Notice>}
      {dev && profile && e && (
        <p className="small">
          Profile: <strong>{profile.name}</strong> ({decision.reason}) · {(e.lo / 1000).toFixed(2)}–{(e.hi / 1000).toFixed(2)} kHz · data {rawBitrate(profile.band, profile.mode)} bit/s raw, {Math.round(infoBitrate(profile.band, profile.mode))} bit/s after coding
          {profile.experimental ? ' · experimental' : ''}
        </p>
      )}

      <div className="buttons">
        <button disabled={busy} onClick={() => inputRef.current?.click()}>Choose file…</button>
        {dev && (
          <button disabled={busy} onClick={() => pick(new File([benchPayload('text', 50, 1).buffer as ArrayBuffer], benchName('text', 50, 1), { type: 'text/plain' }))} title="The same 50-byte file as the V3.2 physical test procedure">
            Use the 50-byte test file
          </button>
        )}
        <input ref={inputRef} type="file" hidden onChange={(ev) => pick(ev.target.files?.[0])} />
      </div>
      {file && <p>File: <strong>{file.name}</strong> ({formatBytes(file.size)})</p>}
      <label className="small encrypt-picker">
        Encryption{' '}
        <select value={encryptTo} disabled={busy} onChange={(ev) => setEncryptTo(ev.target.value)}>
          <option value="">Not encrypted (anyone nearby could decode it)</option>
          {security.trusted.map((d) => <option key={d.id} value={d.id}>Encrypted for {d.name} only</option>)}
        </select>
        {security.trusted.length === 0 && <span className="muted"> — to encrypt, pair the devices first (Nearby → Pair a device)</span>}
      </label>
      {peer && file && !sealed && <p className="small muted">Encrypting…</p>}
      {peer && sealed && (
        <p className="small">
          Encrypted for <strong>{peer.name}</strong> (HPKE, authenticated) · {sealed.compressed ? 'compressed, then ' : ''}+{sealed.overheadBytes} B of security data
          · encrypted in {sealed.ms.toFixed(0)} ms. Only {peer.name} can decrypt it; the filename and type are hidden; the size and timing are not.
        </p>
      )}
      {dev && plan && <p className="small muted">SHA-256 <code className="hash">{toHex(plan.info.sha256)}</code> · {describePlan(decision, plan)}{!plan.single ? ` (packets of ≤ ${plan.info.packetSize} B${plan.layout ? `; any ${plan.packetCount} of the ${plan.packetCount + plan.repairCount} rebuild the file${plan.layout.G > 1 ? ` — per group of ≤ ${Math.ceil(plan.packetCount / plan.layout.G)}` : ''}` : ''})` : ''}{plan.info.compressed ? ` · compressed to ${formatBytes(plan.info.payloadSize)}` : ''}</p>}
      {dev && plan && !plan.single && plan.layout && decision.feedback && <p className="small muted">After sending, this device listens briefly (microphone) for the receiver&apos;s quiet answer: “done”, or how many packets are still missing — then only those are sent.</p>}

      {dev && <label className="volume">
        Volume (digital level {amplitude.toFixed(2)} of max {QUIET_MAX_AMPLITUDE}; set your device volume to a normal level)
        <input type="range" min={0.02} max={QUIET_MAX_AMPLITUDE} step={0.01} value={amplitude} disabled={busy} onChange={(ev) => onSettings({ ...settings, v5: { ...settings.v5, amplitude: Number(ev.target.value) } })} />
      </label>}

      <div className="buttons">
        <button className="primary" disabled={!plan || busy || !resolved.ok} onClick={start}>{passes ? 'Send again (whole file)' : 'Start quiet transmission'}</button>
        <button disabled={status !== 'playing'} onClick={stop}>Stop</button>
        {dev && <button disabled={!plan || busy} onClick={doExport}>Export WAV</button>}
      </div>

      {estimate && <p className="small muted">{dev ? 'Estimated one-way airtime' : 'Takes about'} {formatDuration(estimate.seconds)}</p>}
      {(status === 'playing' || status === 'finished' || status === 'stopped') && repair?.state !== 'listening' && progress && (
        <>
          <Progress value={done} label={status === 'playing' ? `Playing burst ${Math.min(progress.total, Math.max(0, progress.index) + 1)} / ${progress.total} — ${formatDuration(progress.elapsed)} of ${formatDuration(progress.duration)}` : status === 'finished' ? 'Playback finished' : 'Stopped'} />
          {dev && <p className="small muted">Output {progress.sampleRate} Hz (synthesised directly at this rate) · measured peak {progress.peak.toFixed(3)} · RMS {progress.rms.toFixed(3)} (digital)</p>}
        </>
      )}
      {(() => {
        const st = status === 'playing' && !progress && (!repair || repair.phase === 'transmitting')
          ? { text: 'Preparing playback', detail: null, kind: 'busy' } : senderState(status, repair, !!plan && !plan.single && !!plan.layout && decision.feedback);
        return st ? <p className={`receiver-state ${st.kind}`} role="status">{st.text}{repair?.phase === 'delivered' && <span className="small muted">{sent?.peerName ? ` | Verified by ${sent.peerName}` : ' | Unauthenticated acknowledgement'}</span>}{st.detail && repair?.phase !== 'delivered' ? <span className="small muted"> — {st.detail}</span> : null}</p> : null;
      })()}
      {(repair?.timing.firstPassMs != null || oneWayPlayback) && (
        <p className="small">
          Estimated initial airtime {formatDuration((repair?.timing.firstPassMs ?? oneWayPlayback?.airMs ?? 0) / 1000)}
          {repair?.timing.confirmedMs != null ? ` | Confirmed delivery in ${formatDuration(repair.timing.confirmedMs / 1000)} from Send` : ''}
        </p>
      )}
      {dev && repair && sent && (
        <details>
          <summary>Recovery diagnostics (this device, sender)</summary>
          <p className="small muted">
            {micLine(senderMic)}
            {micProcessingOn(senderMic) ? ' — the browser kept some audio processing on: it may weaken the receiver’s quiet answers.' : ''}
          </p>
          <p className="small muted">
            Answers decoded {repair.answersHeard} · detected but unreadable {repair.undecodedAnswers} · polls this pass {repair.polls} · repair rounds {repair.repairPasses}
            {repair.blindPasses ? ` (+${repair.blindPasses} without an answer)` : ''} · last repair modulation {repair.lastRepairMode ?? '—'} · listen window {(repair.listenMs / 1000).toFixed(1)} s
          </p>
          <dl className="small">
            <dt>Sender session</dt><dd>{repair.timing.sessionMs == null ? '-' : formatDuration(repair.timing.sessionMs / 1000)}</dd>
            <dt>Playback preparation (est.)</dt><dd>{repair.timing.preparationMs == null ? '-' : formatDuration(repair.timing.preparationMs / 1000)}</dd>
            <dt>Feedback wait</dt><dd>{formatDuration(repair.timing.waitingMs / 1000)}</dd>
            <dt>Estimated rendered airtime</dt><dd>{formatDuration(repair.timing.airMs / 1000)} total, {formatDuration(repair.timing.repairAirMs / 1000)} repair, {formatDuration(repair.timing.controlMs / 1000)} control</dd>
            {repair.timing.confirmedMs !== null && <><dt>Confirmed original-file goodput (from Send)</dt><dd>{Math.round(sent.originalBytes * 8000 / repair.timing.confirmedMs)} bit/s</dd></>}
          </dl>
          <div className="buttons">
            <button
              onClick={() =>
                void copyText(
                  senderReport({
                    version: `${APP_VERSION} (build ${BUILD_ID})`,
                    file: { name: sent.plan.info.name, size: sent.plan.info.originalSize, sha256: toHex(sent.plan.info.sha256), packets: sent.plan.packetCount, repairs: sent.plan.repairCount, packetSize: sent.plan.info.packetSize, groups: sent.plan.layout?.G ?? 0 },
                    profile: sent.plan.profile.name,
                    preference: sent.preference,
                    snapshot: repair,
                    mic: senderMic,
                    micNote,
                    originalBytes: sent.originalBytes,
                    payloadBytes: sent.plan.info.payloadSize,
                  }),
                ).then((ok) => setCopied(ok ? 'Sender report copied.' : 'Copying failed (clipboard not available).'))
              }
            >
              Copy sender report
            </button>
            {copied && <span className="small muted">{copied}</span>}
          </div>
          <div className="table-wrap">
            <table className="bench">
              <thead><tr><th>Time (s)</th><th>Pass</th><th>Event</th><th>Detail</th></tr></thead>
              <tbody>
                {repair.events.slice(-40).map((e, i) => (
                  <tr key={i}><td>{(e.t / 1000).toFixed(2)}</td><td>{e.pass}</td><td>{e.kind}</td><td>{e.detail ?? ''}</td></tr>
                ))}
              </tbody>
            </table>
          </div>
        </details>
      )}
      {micNote && <Notice kind="warn">{micNote}</Notice>}
      {settings.v3.preference === 'speed' && speedShouldSuggestAutomatic(observation) && repair && repair.state !== 'sending' && repair.state !== 'listening' && (
        <Notice kind="info">
          Speed’s fast coding lost {Math.round((observation?.loss ?? 0) * 100)} % of its first pass on this channel. Automatic (or Reliability) is likely to
          deliver sooner here.
        </Notice>
      )}
      {repair?.state === 'failed' && <Notice kind="error">{repair.status}. Move the devices closer, choose Reliability, or send again.</Notice>}
      {status === 'finished' && repair?.state !== 'confirmed' && !dev && (
        <Notice kind="ok">Playback finished. This is <strong>not</strong> a delivery confirmation: check the receiving device. If nothing arrived, move closer, choose Reliability, and send again.</Notice>
      )}
      {status === 'finished' && repair?.state !== 'confirmed' && dev && (
        <Notice kind="ok">
          Playback finished (this is <strong>not</strong> a delivery confirmation). If the receiver reports missing packets, enter them below and send
          only those; if it detected nothing, send again quietly, move the slider to Reliability (V6 Robust), try V6 Compatibility or the Original V5 modem
          (Advanced engineering settings → Quiet modem), move the devices closer, or — only if you choose to — turn Quiet transmission off to use the audible modes.
        </Notice>
      )}
      {status === 'stopped' && <Notice kind="warn">Transmission stopped.</Notice>}
      {dev && plan && !plan.single && (
        <div className="buttons">
          <label className="inline">Send only packets <input placeholder="e.g. 3-5, 9" value={selection} disabled={busy} onChange={(ev) => setSelection(ev.target.value)} /></label>
          <button disabled={busy || !selection.trim()} onClick={playSelection}>Send selected packets</button>
        </div>
      )}
      {error && <Notice kind="error">{error}</Notice>}

      {dev && analysis && e && (
        <details>
          <summary>Transmission diagnostics (digital waveform analysis)</summary>
          <p className="small muted">
            Analysis of the samples sent to the speaker (first {Math.min(6, full.length)} bursts at 48 kHz). V6 is a multicarrier signal: its peak-to-average
            ratio is higher than V5&apos;s, so the same volume setting carries less power. A clean digital waveform does not guarantee clean sound.
          </p>
          {plan && estimate && <p className="small muted">
            Data symbols: {rawBitrate(plan.profile.band, plan.profile.mode)} coded bit/s |
            {Math.round(infoBitrate(plan.profile.band, plan.profile.mode))} information bit/s before framing.
            One-way plan: {estimate.bursts} bursts | {plan.info.payloadSize} transport bytes |
            {Math.round(plan.info.payloadSize * 8 / estimate.seconds)} transport bit/s (estimate).
          </p>}
          <SpectrumChart analysis={analysis} loHz={e.lo} hiHz={e.hi} title="Spectrum of the generated transmission" />
          <AnalysisStats a={analysis} />
        </details>
      )}
    </section>
  );
}
