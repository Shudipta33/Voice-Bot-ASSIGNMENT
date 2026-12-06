import type { TtsAdapter } from '../../types';
import { Pcm16Aligner } from '../../util/pcm';

export interface CartesiaTtsOptions {
  apiKey: string;
  model: string; // e.g. sonic-3.6
  voiceId: string;
  version: string; // Cartesia-Version header, e.g. 2026-08-14
  baseUrl?: string;
  fetchImpl?: typeof fetch;
}

/**
 * Cartesia Sonic via the /tts/bytes endpoint. container=raw + pcm_s16le @ 16 kHz gives exactly
 * the pipeline's audio format, so no decoding or resampling is needed.
 */
export class CartesiaTts implements TtsAdapter {
  readonly name = 'cartesia';
  constructor(private readonly o: CartesiaTtsOptions) {}

  async *synthesize(text: string, signal: AbortSignal): AsyncGenerator<Buffer> {
    const f = this.o.fetchImpl ?? fetch;
    const res = await f(`${this.o.baseUrl ?? 'https://api.cartesia.ai'}/tts/bytes`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.o.apiKey}`,
        'Cartesia-Version': this.o.version,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model_id: this.o.model,
        transcript: text,
        voice: { id: this.o.voiceId },
        language: 'en',
        output_format: { container: 'raw', encoding: 'pcm_s16le', sample_rate: 16000 },
      }),
      signal,
    });
    if (!res.ok || !res.body) throw new Error(`Cartesia TTS HTTP ${res.status}: ${(await res.text().catch(() => '')).slice(0, 200)}`);
    const align = new Pcm16Aligner();
    for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
      const out = align.push(Buffer.from(chunk));
      if (out) yield out;
    }
  }
}
