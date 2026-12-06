import { useState } from 'react';
import { setV82ReceiverMode, v82ReceiverMode } from '../../diagFlags';

/** V9.2: run Home → Receive with the V8.2 decoder configuration, for comparison. */
export function V82ReceiverSwitch() {
  const [on, setOn] = useState(v82ReceiverMode);
  return (
    <section className="card">
      <h3>V8.2 receiver (comparison)</h3>
      <label className="check">
        <input type="checkbox" checked={on} onChange={(e) => { setV82ReceiverMode(e.target.checked); setOn(e.target.checked); }} />
        Transfer → Receive uses exactly the V8.2 decoder configuration
      </label>
      <p className="small muted">
        Takes effect the next time you press Start listening in Transfer → Receive. Files are received as in V8.2; messages, announcements and
        distance measurements are not passed to Chats or Nearby while it is on. If files arrive with this on but not with it off, the
        problem is in V9 frame routing, not in the modem.
      </p>
    </section>
  );
}
