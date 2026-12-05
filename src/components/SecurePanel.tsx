/**
 * V8: pairing and trusted devices. Pairing messages travel only as quiet sound (V6 control
 * bursts, 18.5–20 kHz); the 6-digit code is read by a person and typed on the other device —
 * it is never transmitted.
 */
import { useEffect, useRef, useState } from 'react';
import { MicReceiver } from '../audio/receiverSession';
import { WaveformPlayer } from '../audio/waveformPlayer';
import { MicError } from '../audio/microphone';
import { Q6_CONTROL_BAND, renderQ6Control } from '../modem/quiet6/control';
import { quietAmplitude, type AppSettings } from '../settings';
import { securityStore, type TrustedDevice } from '../security/identity';
import { newPairingCode, PAIRING_MESSAGES, PairingSession, validCode, type PairingRole } from '../security/pairing';
import { cryptoAvailable, deviceName, securityChanged, setDeviceName, useSecurity } from '../security/useSecurity';
import { Notice } from './ui';

type Phase = 'idle' | 'running' | 'confirm' | 'done' | 'failed';

export function SecurePanel({ settings, onBusy }: { settings: AppSettings; onBusy: (b: boolean) => void }) {
  const { identity, trusted, error: storeError, ensureIdentity, refresh } = useSecurity();
  const [name, setName] = useState(deviceName);
  const [phase, setPhase] = useState<Phase>('idle');
  const [role, setRole] = useState<PairingRole | null>(null);
  const [code, setCode] = useState('');
  const [typed, setTyped] = useState('');
  const [, setTick] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [confirmReset, setConfirmReset] = useState(false);
  const [removeId, setRemoveId] = useState<string | null>(null);
  const sessionRef = useRef<PairingSession | null>(null);
  const micRef = useRef<MicReceiver | null>(null);
  const playerRef = useRef<WaveformPlayer | null>(null);

  const cleanup = () => {
    sessionRef.current?.cancel();
    micRef.current?.reset();
    micRef.current = null;
    playerRef.current?.close();
    playerRef.current = null;
  };
  useEffect(() => () => cleanup(), []);
  useEffect(() => onBusy(phase === 'running'), [phase, onBusy]);

  const start = async (r: PairingRole) => {
    setError(null);
    const c = r === 'shower' ? newPairingCode() : typed.trim();
    if (r === 'joiner' && !validCode(c)) return setError('Enter the 6-digit code shown on the other device.');
    cleanup();
    // Inside the tap: the microphone's capture hold first, then the speaker (one play-and-record session).
    const mic = new MicReceiver({
      onSnapshot: () => {},
      onLogs: () => {},
      onFile: () => {},
      onError: (m) => setError(m),
      onQ6Control: (tid, payload) => void sessionRef.current?.handle(tid, payload),
    });
    micRef.current = mic;
    const micStarted = mic.start({ profiles: [], maxFileSize: 1 << 16, detectionThreshold: settings.detectionThreshold, acceptData: false, quiet6: [Q6_CONTROL_BAND], q6Threshold: settings.v6.threshold });
    const player = new WaveformPlayer();
    playerRef.current = player;
    setRole(r);
    setCode(r === 'shower' ? c : '');
    setPhase('running');
    try {
      await micStarted;
      const me = await ensureIdentity();
      const amp = quietAmplitude(settings);
      const session = new PairingSession({
        role: r,
        code: c,
        me,
        myName: name || deviceName(),
        io: {
          now: () => performance.now(),
          setTimer: (ms, cb) => window.setTimeout(cb, ms),
          clearTimer: (id) => window.clearTimeout(id),
          send: async (sid, seq, payload) => { await player.play(renderQ6Control(sid, seq, payload, amp)); },
        },
        onUpdate: () => {
          setTick((t) => t + 1);
          const s = sessionRef.current;
          if (!s) return;
          if (s.state === 'verified') { setPhase('confirm'); micRef.current?.stop(); }
          else if (s.state === 'failed') { setPhase('failed'); setError(PAIRING_MESSAGES[s.failure ?? 'invalid-message']); micRef.current?.stop(); }
        },
      });
      sessionRef.current = session;
      session.start();
    } catch (e) {
      setPhase('failed');
      setError(e instanceof MicError ? `${e.message} Pairing needs the microphone and the speaker on both devices.` : (e as Error).message);
      cleanup();
    }
  };

  const trust = async () => {
    const s = sessionRef.current;
    if (!s?.result) return;
    const p = s.result.peer;
    const d: TrustedDevice = { id: p.id, name: p.name, publicKey: p.publicKey, controlKey: s.result.controlKey, fingerprint: p.fingerprint, pairedAt: Date.now() };
    await securityStore().trust(d);
    await refresh();
    securityChanged();
    setPhase('done');
    cleanup();
  };

  const s = sessionRef.current;
  if (!cryptoAvailable()) return <section className="panel"><h2>Secure devices</h2><Notice kind="error">This browser does not provide Web Crypto and IndexedDB on this page (an HTTPS page is required): encrypted transfers are unavailable.</Notice></section>;

  return (
    <section className="panel">
      <h2>Secure devices</h2>
      <Notice kind="info">
        Pair two devices once by typing a 6-digit code; afterwards files sent between them can be <strong>encrypted and authenticated</strong>. Pairing
        messages travel only as quiet sound; the code is never transmitted. Unpaired transfers stay as they are: fast, but{' '}
        <strong>not encrypted</strong>.
      </Notice>
      {storeError && <Notice kind="error">{storeError}</Notice>}
      <p className="small">
        This device&apos;s name for others:{' '}
        <input value={name} maxLength={24} onChange={(e) => { setName(e.target.value); setDeviceName(e.target.value); }} disabled={phase === 'running'} />
        {identity ? <> · key fingerprint <code>{identity.fingerprint}</code></> : ' · no key yet (created when you first pair)'}
      </p>

      {phase !== 'running' && phase !== 'confirm' && (
        <div className="pair-choices">
          <div>
            <button className="primary big" onClick={() => void start('shower')}>Show a pairing code</button>
            <p className="small muted">On this device; type the code on the other one.</p>
          </div>
          <div>
            <label className="small">
              Code shown on the other device{' '}
              <input inputMode="numeric" pattern="[0-9]*" maxLength={6} value={typed} placeholder="123456" onChange={(e) => setTyped(e.target.value.replace(/\D/g, ''))} />
            </label>{' '}
            <button className="big" disabled={typed.length !== 6} onClick={() => void start('joiner')}>Pair with this code</button>
          </div>
        </div>
      )}

      {phase === 'running' && (
        <div className="pair-running">
          {role === 'shower' ? (
            <>
              <p>Type this code on the other device:</p>
              <p className="pair-code" aria-label={`Pairing code ${code.split('').join(' ')}`}>{code.slice(0, 3)} {code.slice(3)}</p>
              <p className="small muted">Listening… keep the devices close together.</p>
            </>
          ) : (
            <p className="receiver-state busy">Authenticating device… (exchanging quiet pairing messages, about 5–10 s)</p>
          )}
          <button onClick={() => { cleanup(); setPhase('idle'); }}>Cancel</button>
        </div>
      )}

      {phase === 'confirm' && s?.result && (
        <div className="success-card">
          <div className="success-title">Code verified — trust this device?</div>
          <p>
            <strong>{s.result.peer.name}</strong> · key fingerprint <code>{s.result.peer.fingerprint}</code>
            {!s.result.acknowledged ? ' (the other device did not confirm that it finished: check it shows success too)' : ''}
          </p>
          <p className="small muted">Both devices proved they used the same code. Trust only a device you are holding or can see.</p>
          <div className="buttons">
            <button className="primary big" onClick={() => void trust()}>Trust this device</button>
            <button onClick={() => { cleanup(); setPhase('idle'); }}>Don’t trust</button>
          </div>
        </div>
      )}
      {phase === 'done' && <Notice kind="ok">✓ Device trusted. Choose it under “Encryption” when sending.</Notice>}
      {error && <Notice kind="error">{error}</Notice>}

      <h3>Trusted devices</h3>
      {trusted.length === 0 ? (
        <p className="small muted">None yet.</p>
      ) : (
        <ul className="received-list-plain">
          {trusted.map((d) => (
            <li key={d.id}>
              <strong>{d.name}</strong> <span className="small muted">· fingerprint <code>{d.fingerprint}</code> · paired {new Date(d.pairedAt).toLocaleDateString()}</span>{' '}
              {removeId === d.id ? (
                <>
                  <button className="danger" onClick={() => void securityStore().revoke(d.id).then(refresh).then(securityChanged).then(() => setRemoveId(null))}>Confirm removal</button>
                  <button onClick={() => setRemoveId(null)}>Keep</button>
                </>
              ) : (
                <button onClick={() => setRemoveId(d.id)}>Remove</button>
              )}
            </li>
          ))}
        </ul>
      )}

      {s && s.events.length > 0 && (
        <details>
          <summary>Pairing diagnostics</summary>
          <p className="small muted">Air time of the four messages ≈ {(PairingSession.airtimeMs() / 1000).toFixed(1)} s (24-character names) · elapsed {(s.elapsedMs / 1000).toFixed(1)} s</p>
          <pre className="small diag-text">{s.events.map((e) => `${(e.t / 1000).toFixed(2)} s  ${e.what}`).join('\n')}</pre>
        </details>
      )}
      <details>
        <summary>Advanced: this device&apos;s key</summary>
        <p className="small">
          The private key cannot be exported (Web Crypto, non-extractable) and stays in this browser’s storage. Clearing the site data deletes it and
          every pairing. Creating a new key also removes every trusted device.
        </p>
        {confirmReset ? (
          <>
            <button className="danger" onClick={() => void securityStore().resetIdentity().then(refresh).then(securityChanged).then(() => setConfirmReset(false))}>Yes, create a new key</button>
            <button onClick={() => setConfirmReset(false)}>Cancel</button>
          </>
        ) : (
          <button onClick={() => setConfirmReset(true)}>Create a new key…</button>
        )}
      </details>
    </section>
  );
}
