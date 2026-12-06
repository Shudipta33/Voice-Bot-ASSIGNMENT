import type { TtsAdapter } from '../../types';
import { Pcm16Aligner } from '../../util/pcm';

export interface ElevenLabsTtsOptions {
  apiKey: string;
  voiceId: string;
  model: string;
  baseUrl?: string;
  fetchImpl?: typeof fetch;
}

/** ElevenLabs streaming TTS. output_format=pcm_16000 returns raw PCM16 @ 16 kHz. */
export class ElevenLabsTts implements TtsAdapter {
  readonly name = 'elevenlabs';
  constructor(private readonly o: ElevenLabsTtsOptions) {}

  async *synthesize(text: string, signal: AbortSignal): AsyncGenerator<Buffer> {
    const f = this.o.fetchImpl ?? fetch;
    const url = `${this.o.baseUrl ?? 'https://api.elevenlabs.io'}/v1/text-to-speech/${encodeURIComponent(this.o.voiceId)}/stream?output_format=pcm_16000`;
    const res = await f(url, {
      method: 'POST',
      headers: { 'xi-api-key': this.o.apiKey, 'Content-Type': 'application/json' },
      body: JSON.stringify({ text, model_id: this.o.model }),
      signal,
    });
    if (!res.ok || !res.body) throw new Error(`ElevenLabs TTS HTTP ${res.status}: ${(await res.text().catch(() => '')).slice(0, 200)}`);
    const align = new Pcm16Aligner();
    for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
      const out = align.push(Buffer.from(chunk));
      if (out) yield out;
    }
  }
}
