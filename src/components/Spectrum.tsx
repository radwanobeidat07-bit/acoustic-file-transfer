import { useEffect, useRef } from 'react';

const MAX_HZ = 6000;

/** Live magnitude spectrum (0–6 kHz) of the microphone input with the profile's tones marked. */
export function Spectrum({ analyser, tones }: { analyser: AnalyserNode | null; tones: number[] }) {
  const canvasRef = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const g = canvas.getContext('2d');
    if (!g) return;
    let raf = 0;
    const data = analyser ? new Float32Array(analyser.frequencyBinCount) : null;
    const draw = () => {
      const w = (canvas.width = canvas.clientWidth * devicePixelRatio);
      const h = (canvas.height = canvas.clientHeight * devicePixelRatio);
      const style = getComputedStyle(canvas);
      g.fillStyle = style.getPropertyValue('--spec-bg') || '#f4f5f7';
      g.fillRect(0, 0, w, h);
      g.strokeStyle = style.getPropertyValue('--spec-tone') || '#c33';
      g.globalAlpha = 0.35;
      for (const f of tones) {
        const x = (f / MAX_HZ) * w;
        g.beginPath();
        g.moveTo(x, 0);
        g.lineTo(x, h);
        g.stroke();
      }
      g.globalAlpha = 1;
      g.fillStyle = style.getPropertyValue('--spec-text') || '#555';
      g.font = `${10 * devicePixelRatio}px sans-serif`;
      for (let f = 1000; f < MAX_HZ; f += 1000) g.fillText(`${f / 1000}k`, (f / MAX_HZ) * w + 2, h - 3);
      if (analyser && data) {
        analyser.getFloatFrequencyData(data);
        const nyq = analyser.context.sampleRate / 2;
        const bins = Math.floor((MAX_HZ / nyq) * data.length);
        g.strokeStyle = style.getPropertyValue('--spec-line') || '#246';
        g.lineWidth = 1.5 * devicePixelRatio;
        g.beginPath();
        for (let i = 0; i < bins; i++) {
          const db = Math.max(-120, Math.min(0, data[i]));
          const x = (i / bins) * w;
          const y = h - ((db + 120) / 120) * h;
          if (i === 0) g.moveTo(x, y);
          else g.lineTo(x, y);
        }
        g.stroke();
      } else {
        g.fillText('spectrum available while listening to the microphone', 8, 14 * devicePixelRatio);
      }
      raf = requestAnimationFrame(draw);
    };
    draw();
    return () => cancelAnimationFrame(raf);
  }, [analyser, tones]);

  return <canvas ref={canvasRef} className="spectrum" aria-label="Microphone spectrum" />;
}
