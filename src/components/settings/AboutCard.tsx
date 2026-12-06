import { useEffect, useState } from 'react';
import { APP_PROTOCOL_VERSION, APP_VERSION, BUILD_DATE, BUILD_ID, FEATURES_EXPERIMENTAL, FEATURES_IMPLEMENTED, HEADER_VERSION, PLATFORM_FEATURE_LEVEL, RELEASE_NOTES, SUPPORTED_MODEMS, buildInfoText } from '../../version';
import { checkDeployedBuild, onUpdateState, updateState } from '../../swUpdate';
import { copyText } from '../../v71/report';

/** V9.2 Settings → About: exactly which build this screen runs, and how to compare two devices. */
export function AboutCard() {
  const [u, setU] = useState(updateState);
  const [msg, setMsg] = useState<string | null>(null);
  useEffect(() => onUpdateState(setU), []);
  return (
    <section className="card">
      <h3>About this version</h3>
      <table className="kv small">
        <tbody>
          <tr><th>Application</th><td>Acoustic {APP_VERSION} ({HEADER_VERSION})</td></tr>
          <tr><th>Build</th><td>{BUILD_ID} · {BUILD_DATE}</td></tr>
          <tr><th>APP frame protocol</th><td>version {APP_PROTOCOL_VERSION} · feature level {PLATFORM_FEATURE_LEVEL} (two-way connection check needs {PLATFORM_FEATURE_LEVEL} on both devices)</td></tr>
          <tr><th>Modems</th><td>{SUPPORTED_MODEMS.join(' · ')}</td></tr>
          <tr><th>Offline copy</th><td>{u.controlled ? 'installed (works without a network)' : 'not active in this tab'}</td></tr>
          <tr><th>Latest deployed</th><td>{u.lastCheck ?? 'not checked yet'}{u.available ? ' — a newer version is available (see the bar at the top)' : ''}</td></tr>
        </tbody>
      </table>
      <details>
        <summary className="small">Features, release notes and limitations</summary>
        <p className="small"><strong>Release notes.</strong> {RELEASE_NOTES}</p>
        <p className="small"><strong>Implemented</strong> (automatically tested; physical tests pending for V9 features):</p>
        <ul className="small">{FEATURES_IMPLEMENTED.map((f) => <li key={f}>{f}</li>)}</ul>
        <p className="small"><strong>Experimental:</strong></p>
        <ul className="small">{FEATURES_EXPERIMENTAL.map((f) => <li key={f}>{f}</li>)}</ul>
        <p className="small muted">Known limitations: V9 features have not been tested between physical devices yet; native apps exist only as unbuilt projects; quiet sound is not private unless the devices are paired. Details: KNOWN_LIMITATIONS.md and VERSION_STATUS.md in the project.</p>
      </details>
      <p className="small muted">
        To check that two devices run the same build, compare the version and build shown at the top of each screen (for example
        “{HEADER_VERSION}”). Both should match; at least the version must be {PLATFORM_FEATURE_LEVEL} for the two-way connection check.
      </p>
      <div className="buttons">
        <button type="button" onClick={() => void checkDeployedBuild().then(() => setMsg('Checked.'))}>Check for a newer version</button>
        <button type="button" onClick={() => void copyText(buildInfoText()).then((ok) => setMsg(ok ? 'Build information copied.' : 'Copying failed.'))}>Copy build information</button>
      </div>
      {msg && <p className="small" role="status">{msg}</p>}
    </section>
  );
}
