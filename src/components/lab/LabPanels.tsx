import { useState } from 'react';
import { APP_KIND_NAMES, decodeApp, formatShortId } from '../../platform/appFrame';
import { channelInfo, PHYSICAL_CHANNELS, usableChannels } from '../../platform/channels';
import { applyDelta, buildDelta, buildManifest, decodeManifest, DELTA_MIME, encodeManifest, isDelta, isManifest, MANIFEST_MIME } from '../../platform/delta';
import { formatDistance } from '../../platform/ranging';
import { formatClock } from '../../platform/clockSync';
import { formatPosition, trilaterate, type Anchor } from '../../platform/spatial';
import { PREF_LABELS, type Prefs } from '../../platform/config';
import { agoLabel, usePlatform } from '../../platform/usePlatform';
import { decodeQ6Frame } from '../../modem/quiet6/frames';
import { formatBytes } from '../../utils/bytes';
import { compressionAvailable } from '../../utils/compression';

async function fileBytes(f: File): Promise<Uint8Array> {
  return new Uint8Array(await f.arrayBuffer());
}

/** V19: three-step delta synchronisation using ordinary acoustic file transfers. */
export function SyncPanel() {
  const p = usePlatform();
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState<string | null>(null);
  const [manifest, setManifest] = useState<{ name: string; bytes: Uint8Array } | null>(null);
  const [delta, setDelta] = useState<{ bytes: Uint8Array; target: File; full: number } | null>(null);
  const [rebuilt, setRebuilt] = useState<{ url: string; name: string; size: number } | null>(null);
  const [deltaIn, setDeltaIn] = useState<Uint8Array | null>(null);
  const received = p.inbox.filter((f) => f.mime === MANIFEST_MIME || f.mime === DELTA_MIME || f.name.endsWith('.aftm') || f.name.endsWith('.aftd'));
  const send = async (name: string, mime: string, bytes: Uint8Array) => {
    setError(null);
    setStatus(`Sending ${name} (${formatBytes(bytes.length)})…`);
    try {
      const r = await p.sendFileOneWay({ name, mime, bytes });
      setStatus(`${name} sent acoustically in ${r.seconds.toFixed(1)} s.`);
    } catch (e) { setError((e as Error).message); setStatus(null); }
  };
  const loadReceived = async (url: string): Promise<Uint8Array> => new Uint8Array(await (await fetch(url)).arrayBuffer());

  return (
    <div className="sync">
      <p className="small muted">
        Update a file that the other device already has an older version of, by sending only what changed. Nothing is overwritten:
        the rebuilt file is offered as a new download, and it is accepted only if its SHA-256 matches the sender’s file.
      </p>
      <section className="card">
        <h3>1 · On the device with the old version</h3>
        <label>Old version<input type="file" onChange={async (e) => { const f = e.target.files?.[0]; if (!f) return; const m = encodeManifest(buildManifest(await fileBytes(f))); setManifest({ name: `${f.name}.aftm`, bytes: m }); }} /></label>
        {manifest && (
          <div className="buttons">
            <span className="small">File signature list: {formatBytes(manifest.bytes.length)}</span>
            <button type="button" className="primary" onClick={() => { p.ensurePlayer(); void send(manifest.name, MANIFEST_MIME, manifest.bytes); }}>Send signature list</button>
            <a className="button" href={URL.createObjectURL(new Blob([manifest.bytes.buffer as ArrayBuffer]))} download={manifest.name}>Save it instead</a>
          </div>
        )}
      </section>
      <section className="card">
        <h3>2 · On the device with the new version</h3>
        <div className="row wrap">
          <label>Received signature list
            <select onChange={async (e) => { const u = e.target.value; if (u) setManifest({ name: 'received.aftm', bytes: await loadReceived(u) }); }} defaultValue="">
              <option value="">{received.length ? 'Choose…' : 'none received yet (listen in Chats or Receive)'}</option>
              {received.map((f) => <option key={f.transferId} value={f.url}>{f.name}</option>)}
            </select>
          </label>
          <label>…or open a saved one<input type="file" accept=".aftm" onChange={async (e) => { const f = e.target.files?.[0]; if (f) setManifest({ name: f.name, bytes: await fileBytes(f) }); }} /></label>
          <label>New version<input type="file" onChange={async (e) => {
            const f = e.target.files?.[0];
            setError(null);
            if (!f || !manifest) return setError('Choose the signature list first.');
            const m = isManifest(manifest.bytes) ? decodeManifest(manifest.bytes) : null;
            if (!m) return setError('That is not a valid signature list.');
            const target = await fileBytes(f);
            setDelta({ bytes: buildDelta(m, target), target: f, full: target.length });
          }} /></label>
        </div>
        {delta && (
          <>
            <p className="small">Changes: <strong>{formatBytes(delta.bytes.length)}</strong> instead of the whole file ({formatBytes(delta.full)}{compressionAvailable() ? ', before compression' : ''}).</p>
            <div className="buttons">
              {delta.bytes.length < delta.full * 0.9
                ? <button type="button" className="primary" onClick={() => { p.ensurePlayer(); void send(`${delta.target.name}.aftd`, DELTA_MIME, delta.bytes); }}>Send changes</button>
                : <span className="small warn-text">The changes are not meaningfully smaller than the file. Send the whole file from Home instead.</span>}
            </div>
          </>
        )}
      </section>
      <section className="card">
        <h3>3 · Back on the device with the old version</h3>
        <div className="row wrap">
          <label>Received changes
            <select onChange={async (e) => { const u = e.target.value; if (u) setDeltaIn(await loadReceived(u)); }} defaultValue="">
              <option value="">{received.length ? 'Choose…' : 'none received yet'}</option>
              {received.map((f) => <option key={f.transferId} value={f.url}>{f.name}</option>)}
            </select>
          </label>
          <label>…or open saved changes<input type="file" accept=".aftd" onChange={async (e) => { const f = e.target.files?.[0]; if (f) setDeltaIn(await fileBytes(f)); }} /></label>
          <label>Old version<input type="file" onChange={async (e) => {
            const f = e.target.files?.[0];
            setError(null);
            if (!f || !deltaIn) return setError('Choose the received changes first.');
            if (!isDelta(deltaIn)) return setError('That is not a change file.');
            try {
              const out = applyDelta(await fileBytes(f), deltaIn);
              setRebuilt({ url: URL.createObjectURL(new Blob([out.buffer as ArrayBuffer])), name: f.name.replace(/(\.[^.]*)?$/, ' (updated)$1'), size: out.length });
            } catch (er) { setError((er as Error).message); }
          }} /></label>
        </div>
        {rebuilt && <p className="ok-text">Rebuilt and verified (SHA-256 matches the new version): <a className="button primary" href={rebuilt.url} download={rebuilt.name}>Save {rebuilt.name}</a> ({formatBytes(rebuilt.size)})</p>}
      </section>
      {status && <p className="small" role="status">{status}</p>}
      {error && <p className="error-text" role="alert">{error}</p>}
    </div>
  );
}

/** V17 channel inspector: configuration plus what this device actually heard. */
export function ChannelsPanel() {
  const p = usePlatform();
  const rate = p.captureRate;
  const usable = new Set(usableChannels(rate ?? 48000).map((c) => c.index));
  return (
    <div>
      <p className="small muted">
        Logical channels (rooms, conversations) take turns on one physical channel with listen-before-talk. Physical channels A, B and C do not
        overlap and can carry traffic at the same time; Main overlaps A and B and is the file-transfer band. Activity below counts only frames this
        device actually decoded.
      </p>
      <table className="kv">
        <thead><tr><th>Channel</th><th>Band</th><th>Carriers</th><th>Raw rate (DBPSK / DQPSK)</th><th>This device</th><th>Heard</th></tr></thead>
        <tbody>
          {PHYSICAL_CHANNELS.map((c) => {
            const i = channelInfo(c);
            const s = p.bandStats.get(c.band.key);
            return (
              <tr key={c.index}>
                <td>{c.name}</td>
                <td>{(i.loHz / 1000).toFixed(2)}–{(i.hiHz / 1000).toFixed(2)} kHz</td>
                <td>{i.carriers}</td>
                <td>{i.rawBitrateByMode[0].bps} / {i.rawBitrateByMode[1].bps} bit/s</td>
                <td>{rate === null ? 'not listening' : usable.has(c.index) ? `usable at ${rate} Hz` : `not at ${rate} Hz`}</td>
                <td>{s ? `${s.frames} frame${s.frames === 1 ? '' : 's'}, last ${agoLabel(performance.now() - s.last)}, SNR ${s.snrDb.toFixed(0)} dB` : '—'}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
      <p className="small muted">“Usable” checks only the sample rate. Whether a speaker and microphone actually pass a band is a property of the hardware: use the test signal under Home → Send → Quiet tools.</p>
    </div>
  );
}

export function DistancePanel() {
  const p = usePlatform();
  const node = p.node;
  const measured = node ? [...node.peers.values()].filter((d) => d.distance) : [];
  return (
    <div>
      <p className="small muted">
        Experimental two-way acoustic ranging. Both devices record; each plays a short chirp (18–20 kHz) and finds both chirps in its own
        recording. Playback and recording delays cancel out; what remains is the sound’s travel time. Distance = 343 m/s × (difference of the two
        intervals) / 2, plus each device’s own speaker-to-microphone spacing. Start a measurement from Nearby → Devices heard.
      </p>
      <label>
        Speaker-to-microphone offset (metres, average of both devices)
        <input type="number" step={0.01} min={0} max={0.5} value={p.settings.rangingOffsetM} onChange={(e) => p.updateSettings({ rangingOffsetM: Math.max(0, Math.min(0.5, Number(e.target.value) || 0)) })} />
      </label>
      <p className="small muted">Calibrate by measuring at a known distance (for example 1.00 m with a tape measure) and adjusting the offset by the error. Results are shown only after valid measurements; repeated exchanges are combined by their median.</p>
      {measured.length > 0 && (
        <table className="kv"><tbody>{measured.map((d) => <tr key={d.id}><th>{d.name}</th><td>{formatDistance(d.distance!.m, d.distance!.uncertaintyM)} · {d.distance!.samples} exchange(s)</td></tr>)}</tbody></table>
      )}
      {node?.ranging && <p className="small">Last run: {node.ranging.detail}</p>}
      <PositionPanel />
      <ClockPanel />
    </div>
  );
}

const ANCHOR_KEY = 'aft9-anchors';
function loadAnchors(): Record<string, { x: number; y: number }> {
  try { return JSON.parse(localStorage.getItem(ANCHOR_KEY) ?? '{}') ?? {}; } catch { return {}; }
}

/** V25 (experimental): this device's position from ≥ 3 measured devices at positions the user entered. */
function PositionPanel() {
  const p = usePlatform();
  const node = p.node;
  const measured = node ? [...node.peers.values()].filter((d) => typeof d.distance?.m === 'number') : [];
  const [pos, setPos] = useState(loadAnchors);
  const save = (next: typeof pos) => { setPos(next); try { localStorage.setItem(ANCHOR_KEY, JSON.stringify(next)); } catch { /* ignore */ } };
  const anchors: Anchor[] = measured.filter((d) => pos[d.id] && Number.isFinite(pos[d.id].x) && Number.isFinite(pos[d.id].y))
    .map((d) => ({ id: d.id, name: d.name, x: pos[d.id].x, y: pos[d.id].y, d: d.distance!.m!, unc: Math.max(0.05, d.distance!.uncertaintyM) }));
  const result = trilaterate(anchors);
  return (
    <section className="card">
      <h3>Position from anchors (experimental)</h3>
      <p className="small muted">
        One device measures distances, not directions. If three or more devices stay at places you know (measure them with a tape: x and y in metres
        from a corner of the room), enter their positions here; after measuring the distance to each, this device’s position is computed by
        trilateration. Positions stay on this device.
      </p>
      {measured.length === 0 ? <p className="small">Measure the distance to at least three devices first (Nearby → Measure distance).</p> : (
        <table className="kv"><tbody>{measured.map((d) => (
          <tr key={d.id}>
            <th>{d.name}<div className="small muted">{formatDistance(d.distance!.m, d.distance!.uncertaintyM)}</div></th>
            <td className="row">
              <label className="small">x <input type="number" step={0.05} value={pos[d.id]?.x ?? ''} onChange={(e) => save({ ...pos, [d.id]: { x: e.target.value === '' ? NaN : Number(e.target.value), y: pos[d.id]?.y ?? NaN } })} /></label>
              <label className="small">y <input type="number" step={0.05} value={pos[d.id]?.y ?? ''} onChange={(e) => save({ ...pos, [d.id]: { x: pos[d.id]?.x ?? NaN, y: e.target.value === '' ? NaN : Number(e.target.value) } })} /></label>
            </td>
          </tr>
        ))}</tbody></table>
      )}
      <p className="small" role="status">{formatPosition(result)}</p>
    </section>
  );
}

/** V29 (experimental): offset and drift between this device's and a peer's microphone sample clocks. */
function ClockPanel() {
  const p = usePlatform();
  const node = p.node;
  const peers = node ? [...node.peers.values()] : [];
  const [peer, setPeer] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const target = peer ?? peers[0]?.id ?? null;
  const run = node?.clock;
  return (
    <section className="card">
      <h3>Clock offset (experimental)</h3>
      <p className="small muted">
        Uses the same two-way chirp exchange as distance measurement. Each device timestamps both chirps on its own microphone sample clock,
        which gives the offset between the two sample clocks and, with several exchanges, how fast one drifts against the other (ppm).
        This is the microphone clock only, not the device’s wall clock or playback timing. Both devices need V9.1 and must be listening.
      </p>
      <div className="row">
        <select value={target ?? ''} onChange={(e) => setPeer(Number(e.target.value))} disabled={!peers.length} aria-label="Device">
          {peers.length ? peers.map((d) => <option key={d.id} value={d.id}>{d.name}</option>) : <option value="">No device heard yet</option>}
        </select>
        <button type="button" disabled={busy || target === null || !p.listening} title={p.listening ? '4 exchanges, about 30 s' : 'Start listening first'} onClick={() => {
          if (!node || target === null) return;
          setBusy(true); setErr(null);
          node.estimateClockOffset(target, 4).catch((e: Error) => setErr(e.message)).finally(() => setBusy(false));
        }}>{busy ? 'Measuring…' : 'Estimate clock offset'}</button>
      </div>
      {err && <p className="small error" role="alert">{err}</p>}
      {run && (
        <p className="small" role="status">
          {run.state === 'measuring' ? run.detail : `${formatClock(run.result)} (${run.detail}).`}
        </p>
      )}
    </section>
  );
}

/** V15/V30 developer tools: SDK pointer and an APP-frame inspector. */
export function DeveloperPanel() {
  const [hex, setHex] = useState('');
  let decoded: string;
  try {
    const clean = hex.replace(/[^0-9a-f]/gi, '');
    if (!clean) decoded = '';
    else {
      const bytes = new Uint8Array(clean.match(/../g)!.map((h) => parseInt(h, 16)));
      // Accept either a whole V6 frame (type byte … CRC) or a bare APP body.
      const q6 = decodeQ6Frame(bytes, 1 << 20);
      const body = q6.ok && q6.frame.type === 'app' ? q6.frame.data : bytes;
      const d = decodeApp(body);
      decoded = d.ok
        ? JSON.stringify({ kind: APP_KIND_NAMES[d.frame.kind] ?? d.frame.kind, secure: d.frame.secure, src: formatShortId(d.frame.src), dst: d.frame.dst ? formatShortId(d.frame.dst) : 'everyone', channel: d.frame.chan, id: d.frame.id, relay: d.frame.relay ?? null, payloadBytes: d.frame.payload.length, v6Frame: q6.ok ? 'CRC-32 ok' : 'not a V6 frame (bare APP body)' }, null, 2)
        : `Not an APP frame: ${d.reason}`;
    }
  } catch (e) {
    decoded = (e as Error).message;
  }
  return (
    <div>
      <section className="card">
        <h3>SDK</h3>
        <p className="small">
          The communication engine is usable without this interface: <code>src/sdk/</code> exposes <code>AcousticClient</code> (listen, send messages,
          send files, broadcast, discover, measure distance) and offline helpers that encode files to WAV and decode recordings in Node or a browser.
          See <code>docs/SDK.md</code> and the CLI in <code>tools/acoustic-cli.mjs</code>.
        </p>
        <pre className="code">{`import { AcousticClient } from './sdk';
const client = new AcousticClient({ name: 'Kiosk' });
await client.startListening();          // needs a user gesture in browsers
client.on('message', (m) => console.log(m.from, m.text));
await client.sendMessage('all', 'Hello'); // resolves with the delivery state`}</pre>
      </section>
      <ConfigSender />
      <section className="card">
        <h3>Protocol inspector</h3>
        <label>APP frame (hex)<textarea rows={3} value={hex} onChange={(e) => setHex(e.target.value)} placeholder="71 01 00 12 34 ab cd 00 00 00 2a …" /></label>
        {decoded && <pre className="code">{decoded}</pre>}
        <p className="small muted">The wire format is specified in docs/PROTOCOL_SPEC.md.</p>
      </section>
    </div>
  );
}

export function PlatformDiagnostics() {
  const p = usePlatform();
  const n = p.node;
  if (!n) return null;
  return (
    <div>
      <table className="kv">
        <tbody>
          <tr><th>This device</th><td>{n.name} · short id {formatShortId(n.id)}</td></tr>
          <tr><th>Listening</th><td>{p.externalListening ? 'through Home → Receive' : p.ownListening ? `own microphone (${p.health?.state ?? 'starting'})` : 'off'}</td></tr>
          <tr><th>Frames in / out</th><td>{n.stats.framesIn} / {n.stats.framesOut} · estimated own air time {(n.stats.airtimeMs / 1000).toFixed(1)} s</td></tr>
          <tr><th>Rejected</th><td>{n.stats.malformed} malformed · {n.stats.authFailures} failed authentication · {n.stats.duplicates} duplicates · {n.stats.replays} replays from an earlier session</td></tr>
          <tr><th>Relayed</th><td>{n.stats.relayed} (relaying is {p.settings.relay ? 'on' : 'off'})</td></tr>
          <tr><th>Transmit queue</th><td>{n.queueLength}</td></tr>
        </tbody>
      </table>
      <h3>Event log</h3>
      <ol className="log small">{n.log.slice(-60).reverse().map((l, i) => <li key={i}>{(l.t / 1000).toFixed(1)} s — {l.what}</li>)}</ol>
    </div>
  );
}

/** V20 (experimental): propose preferences to a paired device, which must approve them. */
function ConfigSender() {
  const p = usePlatform();
  const node = p.node;
  const trusted = p.trustedShortIds();
  const peers = node ? [...node.peers.values()].filter((d) => trusted.has(d.id)) : [];
  const [peer, setPeer] = useState<number | null>(null);
  const [prefs, setPrefs] = useState<Prefs>({});
  const [state, setState] = useState<string | null>(null);
  const target = peer ?? peers[0]?.id ?? null;
  const toggle = (k: 'discoverable' | 'receipts' | 'readReceipts') => setPrefs((x) => {
    const n = { ...x };
    if (n[k] === undefined) n[k] = true; else if (n[k] === true) n[k] = false; else delete n[k];
    return n;
  });
  return (
    <section className="card">
      <h3>Device configuration (experimental)</h3>
      <p className="small muted">
        Propose a few settings to a paired device. The proposal is encrypted, and the other device shows each change and applies it only if its user
        taps Apply. Only these settings exist; nothing else can be sent.
      </p>
      {peers.length === 0 ? <p className="small">No paired device heard yet (pair in Nearby → Trusted devices, then announce).</p> : (
        <>
          <label>Device <select value={target ?? ''} onChange={(e) => setPeer(Number(e.target.value))}>{peers.map((d) => <option key={d.id} value={d.id}>{d.name}</option>)}</select></label>
          <label>{PREF_LABELS.name} <input maxLength={24} value={prefs.name ?? ''} placeholder="unchanged" onChange={(e) => setPrefs((x) => { const n = { ...x }; if (e.target.value) n.name = e.target.value; else delete n.name; return n; })} /></label>
          <label>{PREF_LABELS.theme} <select value={prefs.theme ?? ''} onChange={(e) => setPrefs((x) => { const n = { ...x }; if (e.target.value) n.theme = e.target.value as Prefs['theme']; else delete n.theme; return n; })}>
            <option value="">unchanged</option><option value="system">System</option><option value="light">Light</option><option value="dark">Dark</option>
          </select></label>
          {(['discoverable', 'receipts', 'readReceipts'] as const).map((k) => (
            <p key={k} className="small"><button type="button" onClick={() => toggle(k)}>{prefs[k] === undefined ? 'unchanged' : prefs[k] ? 'On' : 'Off'}</button> {PREF_LABELS[k]}</p>
          ))}
          <button type="button" className="primary" disabled={!Object.keys(prefs).length || target === null || !p.listening} title={p.listening ? '' : 'Start listening first'} onClick={() => {
            if (target === null) return;
            setState('Sending…');
            p.proposeConfig(target, prefs).then((s) => setState(s === 'delivered' ? 'Delivered: waiting for the other user to apply or reject it.' : s === 'unconfirmed' ? 'Sent, but delivery was not confirmed.' : `Not sent (${s}).`)).catch((e: Error) => setState(e.message));
          }}>Send proposal</button>
          {state && <p className="small" role="status">{state}</p>}
        </>
      )}
    </section>
  );
}
