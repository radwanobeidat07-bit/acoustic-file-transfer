// AudioWorklet processor: forwards raw microphone samples, unmodified, in blocks of
// 2048 to a MessagePort connected directly to the decoder Web Worker.
// V7.1: each block carries the audio frame index of its first sample, so the worker can
// detect render quanta the browser skipped (input lost before the decoder).
// V8: reports to the main thread (this.port) when the first input arrives and how many
// frames it has received (about twice a second), so "Ready to receive" means samples flow.
// Kept as plain JavaScript (not bundled) so it loads identically in dev and production.
class AfxCaptureProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.target = null;
    this.block = new Float32Array(2048);
    this.fill = 0;
    this.expected = -1;
    this.frames = 0;
    this.reported = 0;
    this.port.onmessage = (e) => {
      if (e.data && e.data.type === 'port') this.target = e.data.port;
    };
  }

  process(inputs) {
    const input = inputs[0];
    const ch = input && input[0];
    if (ch && ch.length) {
      this.frames += ch.length;
      if (this.reported === 0 || this.frames - this.reported >= 24000) {
        this.reported = this.frames;
        this.port.postMessage({ type: 'stats', frames: this.frames });
      }
    }
    if (ch && this.target) {
      // currentFrame: index of this render quantum's first frame (AudioWorkletGlobalScope).
      const gap = this.expected >= 0 && currentFrame > this.expected ? currentFrame - this.expected : 0;
      this.expected = currentFrame + ch.length;
      if (gap > 0) this.target.postMessage({ gap });
      let i = 0;
      while (i < ch.length) {
        const n = Math.min(ch.length - i, this.block.length - this.fill);
        this.block.set(ch.subarray(i, i + n), this.fill);
        this.fill += n;
        i += n;
        if (this.fill === this.block.length) {
          this.target.postMessage(this.block, [this.block.buffer]);
          this.block = new Float32Array(2048);
          this.fill = 0;
        }
      }
    }
    return true;
  }
}

registerProcessor('afx-capture', AfxCaptureProcessor);
