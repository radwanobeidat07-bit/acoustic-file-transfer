import { useEffect, useState } from 'react';
import { listMicrophones, platformInfo, WINDOWS_MIC_HELP, type MicrophoneChoice } from '../../audio/microphone';
import { BAND_STAGE_TEXT, diagnose, MSG, type Finding } from '../../diag/receiveTest';
import { channelText } from '../../diag/transmitTest';
import { channelTier } from '../../platform/channels';
import { LEAD_OPTIONS_MS, profileLabel, profileTier, tierName, type MicReleaseMode } from '../../platform/linkProfile';
import { usePlatform } from '../../platform/usePlatform';
import { useDeveloperMode } from '../../useDeveloperMode';
import { copyText } from '../../v71/report';
import { Notice, Progress, Stat } from '../ui';

const HF_TEXT = 'High-frequency compatibility mode uses 15.25–18 kHz. It is not silent: many people, especially younger ones, and pets can hear it.';
const AUDIBLE_TEXT = 'Audible compatibility mode sends this device’s short frames to that device (answers, acknowledgements, messages, game moves) at 2.25–3.75 kHz. Everyone nearby hears them. Files themselves are never sent this way.';

function Findings({ items }: { items: Finding[] }) {
  if (!items.length) return null;
  return (
    <ul className="fix-findings">
      {items.map((f, i) => (
        <li key={`${f.code}-${i}`} className={`fix-finding fix-${f.level}`}>
          <span className="fix-mark" aria-hidden="true">{f.level === 'ok' ? '✓' : f.level === 'problem' ? '!' : '·'}</span>
          <span><span className="sr-only">{f.level === 'ok' ? 'OK: ' : f.level === 'problem' ? 'Problem: ' : ''}</span>{f.text}</span>
        </li>
      ))}
    </ul>
  );
}

/**
 * V9.4 Fix connection. Works without any connection: one device runs the receive test (it only
 * listens), the other runs the transmit test (it only plays). Every statement shown comes from a
 * measurement on this device.
 */
export function FixConnection({ onClose }: { onClose: () => void }) {
  const p = usePlatform();
  const dev = useDeveloperMode();
  const d = p.diag;
  const node = p.node;
  const [, setTick] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [hf, setHf] = useState(false);
  const [audible, setAudible] = useState(false);
  const [mics, setMics] = useState<MicrophoneChoice[]>([]);
  const [copied, setCopied] = useState<string | null>(null);
  const [showReport, setShowReport] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);

  // The level meter and the live test results are measurements: refresh them four times a second.
  useEffect(() => {
    const id = window.setInterval(() => setTick((x) => x + 1), 250);
    return () => window.clearInterval(id);
  }, []);
  const listening = p.listening;
  useEffect(() => {
    // Input names are only available once the microphone permission was granted.
    if (listening) void listMicrophones().then(setMics);
  }, [listening]);

  const run = async (label: string, f: () => Promise<unknown>) => {
    setError(null);
    setBusy(label);
    try { await f(); } catch (e) { setError((e as Error).message); } finally { setBusy(null); }
  };

  const mic = p.activeReceiver();
  const pipe = p.pipeline();
  const facts = mic?.inputFacts() ?? null;
  const level = mic?.inputLevel() ?? null;
  const prefs = p.linkPrefs;
  const info = platformInfo();
  const rxEvidence = d.rx ? d.evidence() : null;
  const live = rxEvidence ? diagnose(rxEvidence) : null;
  const report = d.report;
  const tx = d.tx;
  const self = d.self;
  const testRunning = !!d.rx || tx?.state === 'running' || self?.state === 'running';

  // "Listening" is never shown merely because permission was granted.
  const micState: { kind: 'ok' | 'warn' | 'error' | 'info'; text: string } = !listening
    ? { kind: 'info', text: 'Not listening. Start listening to check the microphone.' }
    : !pipe || pipe.micFrames <= 0
      ? { kind: 'warn', text: 'The microphone is open, but no samples have arrived from it yet.' }
      : pipe.state === 'failed' || pipe.state === 'stalled'
        ? { kind: 'error', text: `${MSG.decoderStarved} ${pipe.detail}` }
        : !pipe.decoderSamples
          ? { kind: 'warn', text: 'Samples arrive from the microphone; waiting for the decoder to process them.' }
          : facts?.released
            ? { kind: 'info', text: 'The microphone is released for a transmission right now.' }
            : { kind: 'ok', text: 'Live: microphone samples arrive and the decoder is processing them.' };
  const meter = level ? Math.max(0, Math.min(1, (level.rmsDb + 90) / 90)) : 0;
  const suggestions = node ? [...node.peers.values()].filter((x) => x.suggested) : [];

  const selectMic = (deviceId: string) => {
    const m = mics.find((x) => x.deviceId === deviceId);
    p.setLinkPrefs({ inputDeviceId: deviceId || null, inputLabel: m?.label ?? null });
    if (p.ownListening && !testRunning) {
      p.stopListening();
      void p.startListening();
    }
  };

  const acceptSuggestion = (peer: number) => run('accept', async () => {
    const s = node?.peers.get(peer)?.suggested;
    if (!node || !s) return;
    p.ensurePlayer();
    const tier = profileTier(s);
    p.setLinkPrefs({ ...(tier === 'hf' ? { allowHf: true } : {}), ...(tier === 'audible' ? { allowAudible: true } : {}), ...(s.micRelease && prefs.micRelease === 'never' ? { micRelease: 'auto' as MicReleaseMode } : {}) });
    if (!node.acceptSuggested(peer)) throw new Error('The profile could not be applied on this device.');
    await node.checkConnection(peer);
  });

  return (
    <section className="card fix-connection" aria-label="Fix connection">
      <div className="row between wrap">
        <h3>Fix connection</h3>
        <button type="button" className="link" onClick={onClose}>Close</button>
      </div>
      <p className="small muted">
        Finds where a direction stops, by measurement. No connection is needed: run <strong>Receive test</strong> on the device that does not hear the other one,
        then <strong>Transmit test</strong> on the device that is not heard, about one metre apart.
      </p>
      {error && <p className="error-text" role="alert">{error}</p>}

      {suggestions.map((s) => {
        const tier = profileTier(s.suggested!);
        return (
          <Notice key={s.id} kind="warn">
            <strong>{s.name}</strong> decodes this device only with “{profileLabel(s.suggested!)}”, which is not enabled here.{' '}
            {tier === 'hf' ? HF_TEXT : tier === 'audible' ? AUDIBLE_TEXT : 'It releases this device’s microphone while it transmits, so this device hears nothing for about a second around each frame.'}
            <div className="buttons tight">
              <button type="button" className="primary" disabled={!!busy} onClick={() => void acceptSuggestion(s.id)}>{busy === 'accept' ? 'Applying and testing…' : `Allow ${tierName(tier)} and use it`}</button>
            </div>
          </Notice>
        );
      })}

      <h4>1 · Microphone</h4>
      <Notice kind={micState.kind}><span role="status">{micState.text}</span></Notice>
      <div className="stats">
        <Stat label="Input">{facts ? `${facts.label}${facts.fallback ? ' (selected input unavailable: default used)' : ''}` : '—'}</Stat>
        <Stat label="Level now">{level ? `${level.rmsDb.toFixed(0)} dBFS (peak ${level.peakDb.toFixed(0)})` : '—'}</Stat>
        <Stat label="Samples from microphone">{pipe ? pipe.micFrames.toLocaleString() : '—'}</Stat>
        <Stat label="Samples at decoder">{pipe?.decoderSamples != null ? Math.round(pipe.decoderSamples).toLocaleString() : '—'}</Stat>
        <Stat label="Capture dropouts" title="Audio the system captured but did not deliver to this page since the input was opened, as the browser counts it. A dropout breaks the frame it falls in.">{facts ? (facts.dropped ? `${facts.dropped.frames.toLocaleString()} samples (${facts.dropped.ms} ms)` : 'not reported by this browser') : '—'}</Stat>
        <Stat label="Audio context">{facts?.contextState ?? '—'}</Stat>
        <Stat label="Capture rate">{facts ? `${facts.contextRate} Hz${facts.trackRate && facts.trackRate !== facts.contextRate ? ` (device ${facts.trackRate} Hz)` : ''}` : '—'}</Stat>
        <Stat label="Processing applied" title="What the browser reports for this microphone. The app asks for all three to be off.">
          {facts ? `echo cancellation ${String(facts.echoCancellation ?? 'not reported')} · noise suppression ${String(facts.noiseSuppression ?? 'not reported')} · automatic gain ${String(facts.autoGainControl ?? 'not reported')}` : '—'}
        </Stat>
      </div>
      <div className="fix-meter" role="meter" aria-label="Microphone level" aria-valuemin={-90} aria-valuemax={0} aria-valuenow={level ? Math.round(level.rmsDb) : -90}>
        <div className="fix-meter-bar" style={{ width: `${meter * 100}%` }} />
      </div>
      {!listening && !p.externalListening && (
        <div className="buttons tight">
          <button type="button" className="primary" disabled={p.ownStarting} onClick={() => void p.startListening()}>{p.ownStarting ? 'Starting microphone…' : 'Start listening'}</button>
        </div>
      )}
      {dev && (
        <label className="fix-field">
          <span>Microphone used by this app</span>
          <select value={prefs.inputDeviceId ?? ''} disabled={testRunning} onChange={(e) => selectMic(e.target.value)}>
            <option value="">System default</option>
            {prefs.inputDeviceId && !mics.some((m) => m.deviceId === prefs.inputDeviceId) && <option value={prefs.inputDeviceId}>{prefs.inputLabel ?? 'Selected input'} (not present now)</option>}
            {mics.filter((m) => !m.isDefault).map((m) => <option key={m.deviceId} value={m.deviceId}>{m.label}</option>)}
          </select>
          {!mics.length && <span className="small muted">The list appears after listening has started once.</span>}
        </label>
      )}
      <details>
        <summary className="small">Samples arrive but nothing is decoded{info.platform === 'Windows' ? ' on this Windows computer' : ' on a Windows computer'}</summary>
        <ul className="small">
          {WINDOWS_MIC_HELP.map((t) => <li key={t}>{t}</li>)}
        </ul>
      </details>

      <h4>2 · Receive test <span className="small muted">— this device only listens</span></h4>
      {!d.rx ? (
        <>
          <p className="small">While it runs, this device transmits nothing: no announcement, answer, acknowledgement or distance signal. It listens on every band, including the compatibility bands, and measures the other device’s test tones and test frames.</p>
          <div className="buttons tight">
            <button type="button" className="primary" disabled={testRunning || !!busy} onClick={() => void run('rx', () => d.startReceiveTest())}>{busy === 'rx' ? 'Starting…' : 'Start receive test'}</button>
          </div>
        </>
      ) : (
        <>
          <Notice kind="info"><strong>Receive-only.</strong> This device transmits nothing until you stop the test. Now start the Transmit test on the other device.</Notice>
          {rxEvidence && (
            <>
              <div className="stats">
                <Stat label="Running">{rxEvidence.seconds.toFixed(0)} s</Stat>
                <Stat label="Tones captured (microphone released / open)">{(rxEvidence.tonesA ?? []).filter((t) => t.detected).length} / {(rxEvidence.tonesB ?? []).filter((t) => t.detected).length}</Stat>
                <Stat label="Test frames decoded">{rxEvidence.table.frames}</Stat>
                <Stat label="Direct test file">{rxEvidence.directFile === 'verified' ? 'received and verified' : rxEvidence.directFile === 'altered' ? 'received, contents wrong' : 'not received'}</Stat>
              </div>
              <table className="fix-table">
                <thead><tr><th scope="col">Band</th><th scope="col">Furthest stage reached</th><th scope="col">Preambles</th><th scope="col">Valid frames</th></tr></thead>
                <tbody>
                  {rxEvidence.bands.filter((b) => b.channel >= 0).map((b) => (
                    <tr key={b.key}><td>{channelText(b.channel)}</td><td>{BAND_STAGE_TEXT[b.stage]}</td><td>{b.detections}</td><td>{b.framesOk}</td></tr>
                  ))}
                </tbody>
              </table>
            </>
          )}
          <div className="buttons tight">
            <button type="button" className="primary" onClick={() => { p.ensurePlayer(); d.stopReceiveTest(); }}>Stop and show the result</button>
          </div>
          {live && <Findings items={live.filter((f) => f.level !== 'info' || f.code.startsWith('tones'))} />}
        </>
      )}
      {report && !d.rx && (
        <div className="fix-result">
          <p className="small muted">Result of the receive test ({report.evidence.seconds.toFixed(0)} s):</p>
          <Findings items={report.findings} />
          {report.evidence.table.rows.length > 0 && (
            <details>
              <summary className="small">Test frames by condition ({report.evidence.table.frames} decoded)</summary>
              <table className="fix-table">
                <thead><tr><th scope="col">Decoded</th><th scope="col">Condition</th><th scope="col">SNR</th></tr></thead>
                <tbody>
                  {report.evidence.table.rows.map((r) => (
                    <tr key={r.label}><td>{r.decoded} of {r.copies}</td><td>{r.label}</td><td>{r.snrDb !== null ? `${r.snrDb.toFixed(0)} dB` : '—'}</td></tr>
                  ))}
                </tbody>
              </table>
            </details>
          )}
          {report.recommendation && report.from !== null && node && (
            <div className="buttons tight">
              <button type="button" className="primary" disabled={report.sent === 'sending' || !p.listening} title={p.listening ? '' : 'Start listening first: the confirmation arrives by sound'} onClick={() => void run('send', () => d.sendResult())}>
                {report.sent === 'sending' ? 'Sending and waiting for the confirmation…' : `Send the result to ${node.peerName(report.from)}`}
              </button>
              {channelTier(report.recommendation.profile.channel) !== 'quiet' && <span className="tag warn">{tierName(channelTier(report.recommendation.profile.channel))}</span>}
            </div>
          )}
          {report.sent === 'delivered' && <Notice kind="ok"><span role="status">{MSG.bothVerified} {node?.peerName(report.from ?? 0)} confirmed with the new return profile.</span></Notice>}
          {report.sent === 'not-confirmed' && <Notice kind="warn"><span role="status">{node?.peerName(report.from ?? 0)} did not confirm. It must be listening. If it shows a request to allow a compatibility mode under Fix connection, allow it there, then send again.</span></Notice>}
        </div>
      )}

      <h4>3 · Transmit test <span className="small muted">— this device only plays</span></h4>
      {tx?.state === 'running' ? (
        <>
          <Progress value={tx.total ? tx.step / tx.total : 0} label={`Step ${tx.step} of ${tx.total}`} />
          <p className="small" role="status">{tx.label}</p>
          <div className="buttons tight"><button type="button" onClick={() => d.cancelTransmitTest()}>Cancel</button></div>
        </>
      ) : (
        <>
          <p className="small">Plays quiet test tones, then short test frames on every quiet band, with this device’s microphone open and released, through both playback paths, and a real small quiet file (twice). It expects no answer. Takes about {d.estimateSeconds({ hf, audible })} s.</p>
          <label className="check"><input type="checkbox" checked={hf} onChange={(e) => setHf(e.target.checked)} /> <span>Also test 15–17 kHz tones and the high-frequency compatibility bands (15.25–18 kHz). <strong>Not silent:</strong> many people and pets can hear these.</span></label>
          <label className="check"><input type="checkbox" checked={audible} onChange={(e) => setAudible(e.target.checked)} /> <span>Also play audible reference tones (3, 8, 12 kHz) and audible test frames (2.25–3.75 kHz). <strong>Clearly audible</strong>, played at a reduced level.</span></label>
          <div className="buttons tight">
            <button type="button" className="primary" disabled={testRunning || !!busy} onClick={() => void run('tx', () => d.runTransmitTest({ hf, audible }))}>Start transmit test</button>
          </div>
        </>
      )}
      {tx && tx.state !== 'running' && (
        <div className="fix-result">
          <p className="small" role="status">
            Transmit test {tx.state === 'done' ? 'finished' : tx.state}: {tx.sent} test frames played, {tx.failed} failed{tx.fileSent ? ', direct test file played' : ''}.
            {tx.openSent > 0 && <> This device’s own microphone decoded {tx.selfHeard} of the {tx.openSent} frames it sent with its microphone open.</>}
            {' '}“Played” means the browser scheduled the sound; the result is on the other device.
          </p>
          {tx.errors.map((e) => <p key={e} className="small error-text">{e}</p>)}
        </div>
      )}

      <h4>4 · Self-test <span className="small muted">— this device listens to itself</span></h4>
      <p className="small">Plays quiet tones (17.5 kHz and above, nothing audible) and one quiet test frame per band, and measures what this device’s own microphone captures. About 20 s. Keep other devices silent while it runs: their test tones would be counted as this device’s.</p>
      <div className="buttons tight">
        <button type="button" disabled={testRunning || !!busy} onClick={() => void run('self', () => d.runSelfTest())}>{self?.state === 'running' ? `Running: ${self.label}` : 'Run self-test'}</button>
      </div>
      {self && self.state !== 'running' && (
        <div className="fix-result">
          {self.error && <p className="error-text" role="alert">{self.error}</p>}
          <Findings items={self.findings} />
        </div>
      )}

      <h4>Compatibility modes</h4>
      <p className="small muted">Quiet mode (17.5–21 kHz) is the default and is never changed without your choice here. A compatibility mode is used only for a device that a test showed cannot be reached otherwise.</p>
      <label className="check"><input type="checkbox" checked={prefs.allowHf} onChange={(e) => p.setLinkPrefs({ allowHf: e.target.checked })} /> <span><strong>Allow High-frequency compatibility mode.</strong> {HF_TEXT}</span></label>
      <label className="check"><input type="checkbox" checked={prefs.allowAudible} onChange={(e) => p.setLinkPrefs({ allowAudible: e.target.checked })} /> <span><strong>Allow Audible compatibility mode.</strong> {AUDIBLE_TEXT}</span></label>
      <label className="check"><input type="checkbox" checked={prefs.listenAudible || prefs.allowAudible} disabled={prefs.allowAudible} onChange={(e) => p.setLinkPrefs({ listenAudible: e.target.checked })} /> <span>Listen for audible control frames from other devices (this device stays quiet).</span></label>
      <p className="small">This device’s validated profile: {prefs.bootstrap ? <><strong>{profileLabel(prefs.bootstrap)}</strong> <span className={`tag ${profileTier(prefs.bootstrap) === 'quiet' ? 'ok' : 'warn'}`}>{tierName(profileTier(prefs.bootstrap))}</span> <button type="button" className="link" onClick={() => p.setLinkPrefs({ bootstrap: null, leadMs: 80, direct: false })}>Forget</button></> : 'none (quiet mode defaults).'}</p>
      {dev && (
        <div className="fix-dev">
          <label className="fix-field"><span>Release the microphone while transmitting</span>
            <select value={prefs.micRelease} onChange={(e) => p.setLinkPrefs({ micRelease: e.target.value as MicReleaseMode })}>
              <option value="auto">Automatic (tried when a device does not hear this one; Android only)</option>
              <option value="always">Always</option>
              <option value="never">Never</option>
            </select>
          </label>
          <label className="fix-field"><span>Speaker wake-up before each frame</span>
            <select value={prefs.leadMs} onChange={(e) => p.setLinkPrefs({ leadMs: Number(e.target.value) })}>
              {LEAD_OPTIONS_MS.map((ms) => <option key={ms} value={ms}>{ms} ms{ms === 80 ? ' (default)' : ''}</option>)}
            </select>
          </label>
          <label className="check"><input type="checkbox" checked={prefs.direct} onChange={(e) => p.setLinkPrefs({ direct: e.target.checked })} /> <span>Play every frame through the direct file player</span></label>
        </div>
      )}

      <h4>Output levels in use</h4>
      <table className="fix-table">
        <tbody>
          {d.levels().map((l) => <tr key={l.what}><td>{l.what}</td><td>{l.level}</td></tr>)}
        </tbody>
      </table>
      <p className="small muted">Digital peak level, 1.00 = full scale; the app never exceeds 0.70. A profile changes where and how a frame is sent, never how loud.</p>

      <div className="buttons tight">
        <button type="button" onClick={() => void copyText(d.reportText()).then((ok) => { setCopied(ok ? 'Report copied.' : 'Copying is not available here: use “Show report” and copy the text.'); if (!ok) setShowReport(true); })}>Copy report</button>
        <button type="button" className="link" aria-expanded={showReport} onClick={() => setShowReport((x) => !x)}>{showReport ? 'Hide report' : 'Show report'}</button>
        {copied && <span className="small" role="status">{copied}</span>}
      </div>
      {showReport && <textarea className="fix-report" readOnly rows={16} value={d.reportText()} aria-label="Link diagnostic report" />}
      <p className="small muted">The report holds measurements, settings and frame types. It contains no message text, no keys and no audio.</p>
    </section>
  );
}
