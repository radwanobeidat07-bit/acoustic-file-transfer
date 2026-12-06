import { useRef, useState } from 'react';
import { decodeRecording } from '../../audio/receiverSession';
import { decodeWav } from '../../audio/wav';
import { Q6_BANDS, SPEECH_BAND } from '../../modem/quiet6/params';
import { CAPSULE_MIME, capsulePlan, isCapsule, openCapsule, renderCapsule, sealCapsule, type CapsuleProfile } from '../../platform/capsule';
import { usePlatform } from '../../platform/usePlatform';
import { formatBytes } from '../../utils/bytes';

interface Made { url: string; name: string; seconds: number; bytes: number; profile: CapsuleProfile; encrypted: boolean; wav: Uint8Array }
interface Opened { name: string; url: string; size: number; encrypted: boolean; pending?: Uint8Array }

/** V23 data capsules and V21 speaker broadcasts. */
export function CapsulePanel({ maxFileSize }: { maxFileSize: number }) {
  const p = usePlatform();
  const [file, setFile] = useState<File | null>(null);
  const [profile, setProfile] = useState<CapsuleProfile>('quiet');
  const [password, setPassword] = useState('');
  const [made, setMade] = useState<Made | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [opened, setOpened] = useState<Opened | null>(null);
  const [openPw, setOpenPw] = useState('');
  const wavIn = useRef<HTMLInputElement>(null);

  const make = async () => {
    if (!file) return;
    setBusy('make');
    setError(null);
    try {
      const raw = { name: file.name, mime: file.type || 'application/octet-stream', bytes: new Uint8Array(await file.arrayBuffer()) };
      const content = password ? { name: `${file.name}.aftc`, mime: CAPSULE_MIME, bytes: await sealCapsule(raw, password) } : raw;
      const r = renderCapsule(await capsulePlan(content, profile, maxFileSize), p.amplitude);
      if (made) URL.revokeObjectURL(made.url);
      setMade({ url: URL.createObjectURL(new Blob([r.wav.buffer as ArrayBuffer], { type: 'audio/wav' })), name: `${file.name}.${profile}.wav`, seconds: r.seconds, bytes: r.wav.length, profile, encrypted: !!password, wav: r.wav });
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(null);
    }
  };

  const playNow = async () => {
    if (!made) return;
    const pl = p.ensurePlayer();
    setBusy('play');
    try {
      const d = decodeWav(made.wav);
      if (d.sampleRate === pl.sampleRate) await pl.playNative(d.samples);
      else await pl.play(d.samples); // 48 kHz capsule on a 44.1 kHz output: resampled
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(null);
    }
  };

  const open = async (f: File | undefined) => {
    if (!f) return;
    setBusy('open');
    setError(null);
    setOpened(null);
    let got = false;
    try {
      await decodeRecording(f, { profiles: [], maxFileSize, detectionThreshold: 0.2, quiet6: [...Q6_BANDS, SPEECH_BAND] }, {
        onSnapshot: () => {}, onLogs: () => {}, onError: (m) => setError(m),
        onFile: (rf) => {
          got = true;
          if (isCapsule(rf.bytes)) setOpened({ name: rf.name, url: '', size: rf.bytes.length, encrypted: true, pending: rf.bytes });
          else setOpened({ name: rf.name, url: URL.createObjectURL(new Blob([rf.bytes.buffer as ArrayBuffer], { type: rf.mime })), size: rf.bytes.length, encrypted: false });
        },
      });
      if (!got) setError('No complete, verified file was found in this recording.');
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(null);
      if (wavIn.current) wavIn.current.value = '';
    }
  };

  const unlock = async () => {
    if (!opened?.pending) return;
    setBusy('unlock');
    setError(null);
    try {
      const f = await openCapsule(opened.pending, openPw);
      setOpened({ name: f.name, url: URL.createObjectURL(new Blob([f.bytes.buffer as ArrayBuffer], { type: f.mime })), size: f.bytes.length, encrypted: true });
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="capsules">
      <section className="card">
        <h3>Create a capsule</h3>
        <p className="small muted">Encode a file as a WAV recording. Play it later — from this device, another player, or a loudspeaker system — to any device listening with this app.</p>
        <div className="row wrap">
          <label className="grow">File<input type="file" onChange={(e) => { setFile(e.target.files?.[0] ?? null); setMade(null); }} /></label>
          <fieldset className="radio-row">
            <legend className="small">Sound</legend>
            <label className="check"><input type="radio" name="cap-prof" checked={profile === 'quiet'} onChange={() => setProfile('quiet')} /> Quiet (18.5–20 kHz)</label>
            <label className="check"><input type="radio" name="cap-prof" checked={profile === 'speaker'} onChange={() => setProfile('speaker')} /> Speaker-compatible (2.25–3.75 kHz, audible)</label>
          </fieldset>
          <label>Password (optional)<input type="password" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="new-password" /></label>
        </div>
        <p className="small muted">
          {profile === 'quiet'
            ? 'Quiet capsules need lossless audio (WAV) and a speaker that reproduces 18.5–20 kHz. MP3, AAC, phone calls and social-media uploads usually remove that range.'
            : 'Speaker-compatible capsules are clearly audible (a soft warbling tone) but survive ordinary loudspeakers, public-address systems and lossy compression better. Tested here only in simulation.'}
          {password ? ' Encrypted with AES-256-GCM; the key is derived from the password (PBKDF2-SHA-256, 600 000 iterations). Without the password the file cannot be read.' : ' Not encrypted: anyone who plays the recording near a listening device gets the file.'}
        </p>
        <div className="buttons"><button type="button" className="primary" disabled={!file || !!busy} onClick={() => void make()}>{busy === 'make' ? 'Encoding…' : 'Create capsule'}</button></div>
        {made && (
          <div className="result">
            <p><strong>{made.name}</strong> — {made.seconds.toFixed(1)} s of audio, {formatBytes(made.bytes)} WAV (16-bit, 48 kHz){made.encrypted ? ', encrypted' : ''}.</p>
            <div className="buttons">
              <a className="button primary" href={made.url} download={made.name}>Download WAV</a>
              <button type="button" disabled={!!busy} onClick={() => void playNow()}>{busy === 'play' ? 'Playing…' : 'Play through this speaker'}</button>
            </div>
          </div>
        )}
      </section>
      <section className="card">
        <h3>Open a capsule</h3>
        <p className="small muted">Decode a capsule recording (WAV) on this device. Every file is checked against its SHA-256 before it is offered.</p>
        <input ref={wavIn} type="file" accept="audio/wav,.wav" onChange={(e) => void open(e.target.files?.[0])} aria-label="Capsule recording" />
        {busy === 'open' && <p className="small">Decoding…</p>}
        {opened?.pending && (
          <div className="row wrap">
            <label className="grow">This capsule is encrypted. Password<input type="password" value={openPw} onChange={(e) => setOpenPw(e.target.value)} /></label>
            <button type="button" className="primary" onClick={() => void unlock()} disabled={!openPw || !!busy}>Unlock</button>
          </div>
        )}
        {opened && !opened.pending && (
          <p className="ok-text">Verified: <strong>{opened.name}</strong> ({formatBytes(opened.size)}){opened.encrypted ? ', decrypted and authenticated' : ''}. <a className="button" href={opened.url} download={opened.name}>Save file</a></p>
        )}
      </section>
      {error && <p className="error-text" role="alert">{error}</p>}
    </div>
  );
}
