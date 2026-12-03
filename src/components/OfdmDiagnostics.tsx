import { useEffect, useRef } from 'react';
import { constellation, type BitsPerCarrier } from '../dsp/constellation';
import type { OfdmSnapshot } from '../transfer/engine';
import { fmtDb, Stat } from './ui';

function css(el: Element, name: string, fallback: string): string {
  return getComputedStyle(el).getPropertyValue(name).trim() || fallback;
}

function Constellation({ points, bits }: { points: Float32Array; bits: number }) {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const c = ref.current;
    const g = c?.getContext('2d');
    if (!c || !g) return;
    const s = (c.width = c.height = c.clientWidth * devicePixelRatio);
    g.fillStyle = css(c, '--spec-bg', '#eef1f4');
    g.fillRect(0, 0, s, s);
    const scale = s / 3.2;
    const map = (v: number) => s / 2 + v * scale;
    g.strokeStyle = css(c, '--spec-text', '#888');
    g.globalAlpha = 0.4;
    g.beginPath();
    g.moveTo(0, s / 2);
    g.lineTo(s, s / 2);
    g.moveTo(s / 2, 0);
    g.lineTo(s / 2, s);
    g.stroke();
    g.globalAlpha = 1;
    g.fillStyle = css(c, '--spec-line', '#2557a7');
    const r = Math.max(1, devicePixelRatio);
    for (let i = 0; i + 1 < points.length; i += 2) g.fillRect(map(points[i]) - r / 2, map(-points[i + 1]) - r / 2, r, r);
    g.strokeStyle = css(c, '--spec-tone', '#b42318');
    for (const [x, y] of constellation(bits as BitsPerCarrier)) {
      g.beginPath();
      g.arc(map(x), map(-y), 4 * r, 0, 2 * Math.PI);
      g.stroke();
    }
  }, [points, bits]);
  return <canvas ref={ref} className="constellation" aria-label="Equalised constellation of the last burst" />;
}

function CarrierChart({ bins, snr, channel, pilots, binHz }: { bins: Int32Array; snr: Float32Array; channel: Float32Array; pilots: Uint8Array; binHz: number }) {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const c = ref.current;
    const g = c?.getContext('2d');
    if (!c || !g || !bins.length) return;
    const w = (c.width = c.clientWidth * devicePixelRatio);
    const h = (c.height = c.clientHeight * devicePixelRatio);
    g.fillStyle = css(c, '--spec-bg', '#eef1f4');
    g.fillRect(0, 0, w, h);
    const n = bins.length;
    const bw = w / n;
    // SNR bars (0–40 dB).
    for (let i = 0; i < n; i++) {
      const v = Math.max(0, Math.min(40, snr[i]));
      const bh = (v / 40) * h;
      g.fillStyle = pilots[i] ? css(c, '--spec-tone', '#b42318') : v < 8 ? css(c, '--warn', '#9a6200') : css(c, '--spec-line', '#2557a7');
      g.globalAlpha = 0.55;
      g.fillRect(i * bw, h - bh, Math.max(1, bw - 0.5), bh);
    }
    g.globalAlpha = 1;
    // Channel magnitude (relative dB, normalised to its maximum; 40 dB range).
    let mx = -Infinity;
    for (const v of channel) mx = Math.max(mx, v);
    g.strokeStyle = css(c, '--fg', '#222');
    g.lineWidth = 1.2 * devicePixelRatio;
    g.beginPath();
    for (let i = 0; i < n; i++) {
      const y = h - ((Math.max(-40, channel[i] - mx) + 40) / 40) * h;
      if (i === 0) g.moveTo(i * bw + bw / 2, y);
      else g.lineTo(i * bw + bw / 2, y);
    }
    g.stroke();
    g.fillStyle = css(c, '--spec-text', '#555');
    g.font = `${10 * devicePixelRatio}px sans-serif`;
    const f0 = bins[0] * binHz;
    const f1 = bins[n - 1] * binHz;
    g.fillText(`${(f0 / 1000).toFixed(1)} kHz`, 3, 12 * devicePixelRatio);
    const lbl = `${(f1 / 1000).toFixed(1)} kHz`;
    g.fillText(lbl, w - g.measureText(lbl).width - 3, 12 * devicePixelRatio);
  }, [bins, snr, channel, pilots, binHz]);
  return <canvas ref={ref} className="carriers" aria-label="Per-subcarrier SNR (bars) and channel response (line)" />;
}

export function OfdmDiagnostics({ ofdm }: { ofdm: OfdmSnapshot }) {
  const b = ofdm.lastBurst;
  const h = b?.header;
  const binHz = h ? 48000 / h.fftSize : 0;
  const pilotCount = b ? b.pilotMask.reduce((a, v) => a + v, 0) : 0;
  return (
    <details open>
      <summary className="small"><span className="gen-badge gen-v2">V2</span> OFDM receiver</summary>
      <div className="stats">
        <Stat label="OFDM state">{ofdm.state}</Stat>
        <Stat label="Sync correlation (recent max)" title="Schmidl–Cox correlation of the bootstrap preamble">
          {ofdm.recentSyncScore.toFixed(2)}
        </Stat>
        <Stat label="Bursts decoded">{ofdm.bursts}</Stat>
        <Stat label="Header / timing failures">
          {ofdm.headerFailures} / {ofdm.timingFailures}
        </Stat>
      </div>
      {!b || !h ? (
        <p className="small muted">No OFDM burst decoded yet: constellation, channel and SNR measurements appear after the first burst.</p>
      ) : (
        <>
          <div className="ofdm-plots">
            <Constellation points={b.constellation} bits={h.bitsPerCarrier} />
            <div className="grow">
              <CarrierChart bins={b.carrierBins} snr={b.carrierSnrDb} channel={b.channelDb} pilots={b.pilotMask} binHz={binHz} />
              <p className="small muted">
                Bars: per-subcarrier SNR from the training pair (0–40 dB; red = pilot, amber &lt; 8 dB). Line: channel magnitude response (relative, 40 dB span).
              </p>
            </div>
          </div>
          <div className="stats">
            <Stat label="Modulation / coding">
              {b.modulation}, code {b.codeRate}, RS {h.bodyParity}
            </Stat>
            <Stat label="FFT size / cyclic prefix">
              {h.fftSize} / {h.cpLength} samples ({((h.cpLength / 48000) * 1000).toFixed(2)} ms)
            </Stat>
            <Stat label="Subcarriers">
              {b.carrierBins.length - pilotCount} data + {pilotCount} pilots, {(h.loBin * binHz / 1000).toFixed(2)}–{(h.hiBin * binHz / 1000).toFixed(2)} kHz
            </Stat>
            <Stat label="Raw modulation rate">{(b.rawBitrate / 1000).toFixed(2)} kbit/s</Stat>
            <Stat label="Mean subcarrier SNR">{fmtDb(b.snrDb)}</Stat>
            <Stat label="EVM" title="RMS error vector magnitude of equalised data carriers">
              {fmtDb(b.evmDb)} ({(Math.pow(10, b.evmDb / 20) * 100).toFixed(1)}%)
            </Stat>
            <Stat label="Estimated clock offset">{b.clockPpm.toFixed(0)} ppm</Stat>
            <Stat label="FFT window re-alignment">{b.windowShift} samples</Stat>
            <Stat label="Sync / fine-timing score">
              {b.syncScore.toFixed(2)} / {b.timingScore.toFixed(2)}
            </Stat>
            <Stat label="Last burst frames">
              {b.framesOk} ok, {b.framesBad} bad (of {h.frameCount})
            </Stat>
            <Stat label="OFDM symbols in burst">{b.symbols}</Stat>
          </div>
        </>
      )}
    </details>
  );
}
