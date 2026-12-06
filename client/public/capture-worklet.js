// Mic capture: downsample from the AudioContext rate (usually 48 kHz) to 16 kHz mono PCM16,
// emitted in 20 ms frames (320 samples). Box-filter averaging keeps aliasing low enough for speech.
// Each frame also carries its RMS (0..1) so the main thread can detect barge-in without a second analyser.
class CaptureProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.ratio = sampleRate / 16000;
    this.pend = new Float32Array(0);
    this.pos = 0;
    this.frame = new Int16Array(320);
    this.fi = 0;
    this.sumSq = 0;
  }

  process(inputs) {
    const ch = inputs[0] && inputs[0][0];
    if (!ch) return true;

    const merged = new Float32Array(this.pend.length + ch.length);
    merged.set(this.pend);
    merged.set(ch, this.pend.length);
    this.pend = merged;

    while (this.pos + this.ratio <= this.pend.length) {
      const start = Math.floor(this.pos);
      const end = Math.max(start + 1, Math.floor(this.pos + this.ratio));
      let sum = 0;
      for (let i = start; i < end; i++) sum += this.pend[i];
      const v = Math.max(-1, Math.min(1, sum / (end - start)));
      this.pos += this.ratio;

      this.frame[this.fi++] = v < 0 ? v * 0x8000 : v * 0x7fff;
      this.sumSq += v * v;
      if (this.fi === 320) {
        this.port.postMessage({ pcm: this.frame.buffer, rms: Math.sqrt(this.sumSq / 320) }, [this.frame.buffer]);
        this.frame = new Int16Array(320);
        this.fi = 0;
        this.sumSq = 0;
      }
    }

    const drop = Math.floor(this.pos);
    if (drop > 0) {
      this.pend = this.pend.slice(drop);
      this.pos -= drop;
    }
    return true;
  }
}
registerProcessor('capture-processor', CaptureProcessor);
