import type { TtsAdapter } from '../../types';
import { BYTES_PER_MS } from '../../util/pcm';

export interface MockTtsOptions {
  firstChunkDelayMs?: number;
  chunkDelayMs?: number;
  /** Milliseconds of "speech" generated per character of text. */
  msPerChar?: number;
  failWith?: Error;
}

/**
 * Offline stand-in for TTS: streams SILENT audio of a speech-like length, so timing, captions and
 * barge-in can be tested without keys and without any beeping. Real speech needs a real TTS provider.
 */
export class MockTts implements TtsAdapter {
  readonly name = 'mock';
  readonly requests: string[] = [];
  constructor(private readonly o: MockTtsOptions = {}) {}

  async *synthesize(text: string, signal: AbortSignal): AsyncGenerator<Buffer> {
    this.requests.push(text);
    if (this.o.failWith) throw this.o.failWith;
    await sleepAbortable(this.o.firstChunkDelayMs ?? 80, signal);
    const totalMs = Math.min(4000, Math.max(250, text.length * (this.o.msPerChar ?? 45)));
    const chunkMs = 20;
    const chunkBytes = chunkMs * BYTES_PER_MS;
    const total = Math.floor((totalMs / chunkMs)) ;
    for (let c = 0; c < total; c++) {
      if (signal.aborted) return;
      const buf = Buffer.alloc(chunkBytes);
      yield buf;
      await sleepAbortable(this.o.chunkDelayMs ?? 4, signal);
    }
  }
}

function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const t = setTimeout(resolve, ms);
    signal.addEventListener('abort', () => (clearTimeout(t), resolve()), { once: true });
  });
}
