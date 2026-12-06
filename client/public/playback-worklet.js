// Speaker: receives 16 kHz PCM16 chunks, upsamples to the context rate, plays them back-to-back.
// 'flush' empties the queue instantly (barge-in) and reports how much audio was actually played,
// which the server uses to keep only the words the user really heard in the history.
class PlaybackProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.queue = [];
    this.offset = 0;
    this.consumed = 0; // frames of real audio played, at context rate
    this.lastReport = 0;
    this.port.onmessage = (e) => {
      const m = e.data;
      if (m.type === 'audio') this.enqueue(new Int16Array(m.pcm));
      else if (m.type === 'flush') {
        this.queue = [];
        this.offset = 0;
        this.port.postMessage({ type: 'flushed', playedMs: this.playedMs() });
      } else if (m.type === 'reset') {
        this.consumed = 0;
        this.lastReport = 0;
      }
    };
  }

  playedMs() {
    return (this.consumed / sampleRate) * 1000;
  }

  enqueue(i16) {
    const ratio = sampleRate / 16000;
    const outLen = Math.floor(i16.length * ratio);
    const out = new Float32Array(outLen);
    for (let i = 0; i < outLen; i++) {
      const src = i / ratio;
      const i0 = Math.floor(src);
      const frac = src - i0;
      const a = i0 < i16.length ? i16[i0] / 32768 : 0;
      const b = i0 + 1 < i16.length ? i16[i0 + 1] / 32768 : a;
      out[i] = a + (b - a) * frac;
    }
    this.queue.push(out);
  }

  process(_inputs, outputs) {
    const chans = outputs[0];
    const out = chans[0];
    let n = 0;
    while (n < out.length && this.queue.length) {
      const cur = this.queue[0];
      const take = Math.min(out.length - n, cur.length - this.offset);
      out.set(cur.subarray(this.offset, this.offset + take), n);
      n += take;
      this.offset += take;
      if (this.offset >= cur.length) {
        this.queue.shift();
        this.offset = 0;
      }
    }
    for (let i = n; i < out.length; i++) out[i] = 0;
    for (let c = 1; c < chans.length; c++) chans[c].set(out);

    this.consumed += n;
    if (this.consumed - this.lastReport > sampleRate * 0.1) {
      this.lastReport = this.consumed;
      this.port.postMessage({ type: 'progress', playedMs: this.playedMs() });
    }
    return true;
  }
}
registerProcessor('playback-processor', PlaybackProcessor);
