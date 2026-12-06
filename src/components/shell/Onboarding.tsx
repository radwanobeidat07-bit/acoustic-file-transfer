import { useState } from 'react';

const KEY = 'aft9-onboarded';

/** Short, skippable first-run explanation. */
export function Onboarding() {
  const [show, setShow] = useState(() => {
    try { return !localStorage.getItem(KEY); } catch { return false; }
  });
  if (!show) return null;
  const close = () => {
    try { localStorage.setItem(KEY, '1'); } catch { /* ignore */ }
    setShow(false);
  };
  return (
    <div className="onboarding" role="dialog" aria-modal="true" aria-labelledby="onb-title">
      <div className="onboarding-card">
        <h2 id="onb-title">Files and messages over sound</h2>
        <ul>
          <li>This app sends data through your speaker and receives it with your microphone. No Wi-Fi, Bluetooth or internet is used between devices.</li>
          <li>Both devices need this app open. The receiving device needs microphone permission.</li>
          <li>Quiet mode uses high-frequency sound (18.5–20 kHz). Most adults hear little or nothing, but some people and animals can; hardware support varies.</li>
          <li>Sound is not private: anyone nearby with this app can receive unencrypted transfers. Pair devices under Nearby to encrypt.</li>
        </ul>
        <div className="buttons"><button type="button" className="primary" onClick={close} autoFocus>Start</button></div>
      </div>
    </div>
  );
}
