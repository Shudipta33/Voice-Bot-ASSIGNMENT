import type { SttAdapter, SttStream } from '../../types';
import { BYTES_PER_MS } from '../../util/pcm';

export const DEMO_LINES = [
  'Hi, my name is Alex.',
  'Remember that my project deadline is Friday.',
  'What time is it?',
  'What do you remember about me?',
];

export interface MockSttOptions {
  /** Transcripts returned in order (cycling). */
  lines?: string[];
  /** Custom transcriber, e.g. return '' to simulate noise. Receives bytes received and the utterance index. */
  transcriber?: (info: { bytes: number; index: number }) => string;
  finalizeDelayMs?: number;
  /** Throw from finalize() to simulate an STT outage. */
  failWith?: Error;
}

/** Scripted STT: it does not recognise audio. It returns the next scripted line when asked to finalize. */
export class MockStt implements SttAdapter {
  readonly name = 'mock';
  private index = 0;
  constructor(private readonly o: MockSttOptions = {}) {}

  start(opts: { onPartial: (text: string) => void }): SttStream {
    const index = this.index++;
    const lines = this.o.lines ?? DEMO_LINES;
    const target = lines[index % lines.length];
    let bytes = 0;
    let closed = false;
    const words = target.split(' ');
    // Fake live captions: reveal words in proportion to audio received.
    const timer = setInterval(() => {
      if (closed) return;
      const spokenMs = bytes / BYTES_PER_MS;
      const n = Math.min(words.length - 1, Math.floor(spokenMs / 250));
      if (n > 0) opts.onPartial(words.slice(0, n).join(' '));
    }, 150);
    timer.unref();
    const o = this.o;
    return {
      send: (pcm) => {
        bytes += pcm.length;
      },
      finalize: async () => {
        clearInterval(timer);
        if (o.failWith) throw o.failWith;
        await new Promise((r) => setTimeout(r, o.finalizeDelayMs ?? 40));
        return o.transcriber ? o.transcriber({ bytes, index }) : target;
      },
      close: () => {
        closed = true;
        clearInterval(timer);
      },
    };
  }
}
