import type { TtsAdapter } from '../../types';
import { Pcm16Aligner } from '../../util/pcm';

export interface DeepgramTtsOptions {
  apiKey: string;
  model: string;
  baseUrl?: string;
  fetchImpl?: typeof fetch;
}

/** Deepgram Aura via REST. linear16 + container=none gives raw PCM16 at 16 kHz (container defaults to WAV, so it must be set). */
export class DeepgramTts implements TtsAdapter {
  readonly name = 'deepgram';
  constructor(private readonly o: DeepgramTtsOptions) {}

  async *synthesize(text: string, signal: AbortSignal): AsyncGenerator<Buffer> {
    const f = this.o.fetchImpl ?? fetch;
    const qs = new URLSearchParams({ model: this.o.model, encoding: 'linear16', sample_rate: '16000', container: 'none' });
    const res = await f(`${this.o.baseUrl ?? 'https://api.deepgram.com'}/v1/speak?${qs}`, {
      method: 'POST',
      headers: { Authorization: `Token ${this.o.apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ text }),
      signal,
    });
    if (!res.ok || !res.body) throw new Error(`Deepgram TTS HTTP ${res.status}: ${(await res.text().catch(() => '')).slice(0, 200)}`);
    const align = new Pcm16Aligner();
    for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
      const out = align.push(Buffer.from(chunk));
      if (out) yield out;
    }
  }
}
