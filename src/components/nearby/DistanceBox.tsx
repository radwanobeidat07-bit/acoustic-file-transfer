import { useState } from 'react';
import { formatDistance } from '../../platform/ranging';
import { usePlatform } from '../../platform/usePlatform';

/**
 * V9.3 distance to one device, with a real calibration step. Every state comes from the node's
 * ranging run; prerequisites are checked before anything is played. Experimental: browser audio
 * timing has not been verified against tape measurements on real devices.
 */
export function DistanceBox({ peer, onTest }: { peer: number; onTest: () => void }) {
  const p = usePlatform();
  const node = p.node!;
  const [ref, setRef] = useState('1.00');
  const [msg, setMsg] = useState<string | null>(null);
  const blocker = node.rangingBlocker(peer);
  const run = node.ranging && node.ranging.peer === peer ? node.ranging : null;
  const measuring = run?.state === 'measuring';
  const cal = p.settings.rangingCalibration;
  const name = node.peerName(peer);
  const d = node.peers.get(peer)?.distance;
  const calibrate = async () => {
    p.ensurePlayer();
    setMsg(null);
    const r = await node.calibrateRanging(peer, Number(ref.replace(',', '.')));
    if (r.ok) {
      p.updateSettings({ rangingOffsetM: r.offsetM, rangingCalibration: { at: Date.now(), peer: name, referenceM: Number(ref.replace(',', '.')) } });
      setMsg(`Calibrated with ${name}: correction ${r.offsetM >= 0 ? '+' : ''}${(r.offsetM * 100).toFixed(0)} cm from ${r.n} measurements. You can now move the devices and measure.`);
    } else setMsg(`Calibration failed: ${r.reason}`);
  };
  const measure = async () => {
    p.ensurePlayer();
    setMsg(null);
    const r = await node.measureDistance(peer, 3);
    if (r.state === 'failed') setMsg(r.result?.reason === 'cancelled' ? 'Measurement cancelled.' : `Measurement failed: ${r.result?.reason ?? 'unknown reason'}`);
  };
  return (
    <div className="inline-panel" role="group" aria-label={`Distance to ${name}`}>
      <p className="small muted">Experimental. Both devices play a short quiet chirp and time them with their microphones. Not yet verified against tape measurements on real devices.</p>
      {blocker ? (
        <p className="small" role="status">{blocker} {blocker.includes('Test connection') && <button type="button" className="link" onClick={onTest}>Test connection</button>}</p>
      ) : (
        <>
          <ol className="steps small">
            <li>
              <strong>Calibrate</strong> {cal ? <span className="muted">(done {new Date(cal.at).toLocaleDateString()} with {cal.peer} at {cal.referenceM.toFixed(2)} m)</span> : <span className="muted">(not done yet)</span>}: put the devices at a distance you measured with a tape, enter it, and press Calibrate.
              <div className="row">
                <label className="small">Measured distance (m) <input type="number" min={0.1} max={5} step={0.01} value={ref} onChange={(e) => setRef(e.target.value)} style={{ width: '6em' }} /></label>
                <button type="button" disabled={measuring} onClick={() => void calibrate()}>Calibrate</button>
              </div>
            </li>
            <li>
              <strong>Measure</strong>: place the devices where you like and press Measure.
              <div className="row"><button type="button" className="primary" disabled={measuring} onClick={() => void measure()}>Measure distance</button></div>
            </li>
          </ol>
        </>
      )}
      {measuring && (
        <p className="small" role="status">
          {run!.purpose === 'calibrate' ? 'Calibrating' : 'Measuring'}: {run!.detail}{' '}
          <button type="button" onClick={() => node.cancelRanging()}>Cancel</button>
        </p>
      )}
      {!measuring && d && <p role="status"><strong>{formatDistance(d.m, d.uncertaintyM)}</strong> <span className="small muted">from {d.samples} measurement{d.samples === 1 ? '' : 's'}{cal ? '' : ' · not calibrated: may be off by several centimetres'}</span></p>}
      {msg && <p className="small" role="status">{msg}</p>}
    </div>
  );
}
