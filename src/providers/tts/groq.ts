import type { TtsAdapter } from '../../types';
import { decodeWavToPcm16Mono16k } from '../../util/pcm';

export interface GroqTtsOptions {
  apiKey: string;
  model: string; // canopylabs/orpheus-v1-english
  voice: string; // autumn | diana | hannah | austin | daniel | troy
  baseUrl?: string;
  fetchImpl?: typeof fetch;
}

/** Orpheus on Groq accepts at most 200 characters per request. */
export const GROQ_TTS_MAX_CHARS = 200;

/** Split text into pieces of at most `max` characters, preferring sentence, then clause, then word breaks. */
export function splitForTts(text: string, max = GROQ_TTS_MAX_CHARS - 10): string[] {
  const out: string[] = [];
  let rest = text.replace(/\s+/g, ' ').trim();
  while (rest.length > max) {
    const window = rest.slice(0, max);
    let cut = Math.max(window.lastIndexOf('. '), window.lastIndexOf('? '), window.lastIndexOf('! '));
    if (cut < max * 0.4) cut = Math.max(window.lastIndexOf(', '), window.lastIndexOf('; '), window.lastIndexOf(': '));
    if (cut < max * 0.4) cut = window.lastIndexOf(' ');
    if (cut <= 0) cut = max - 1;
    out.push(rest.slice(0, cut + 1).trim());
    rest = rest.slice(cut + 1).trim();
  }
  if (rest) out.push(rest);
  return out;
}

/**
 * Groq text-to-speech (Canopy Labs Orpheus) via the OpenAI-compatible /audio/speech endpoint.
 * The only output format is WAV, so each piece is fetched whole, decoded and resampled to the
 * pipeline's PCM16 mono 16 kHz. The session already sends one sentence at a time, so the first
 * sentence starts playing while later ones are still being generated.
 */
export class GroqTts implements TtsAdapter {
  readonly name = 'groq';
  constructor(private readonly o: GroqTtsOptions) {}

  async *synthesize(text: string, signal: AbortSignal): AsyncGenerator<Buffer> {
    const f = this.o.fetchImpl ?? fetch;
    for (const piece of splitForTts(text)) {
      if (signal.aborted) return;
      const res = await f(`${this.o.baseUrl ?? 'https://api.groq.com/openai/v1'}/audio/speech`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${this.o.apiKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: this.o.model, voice: this.o.voice, input: piece, response_format: 'wav' }),
        signal,
      });
      if (!res.ok) {
        const detail = (await res.text().catch(() => '')).slice(0, 300);
        const hint = /terms/i.test(detail) ? ' (accept the model terms once in the Groq console playground)' : '';
        throw new Error(`Groq TTS HTTP ${res.status}${hint}: ${detail}`);
      }
      const pcm = decodeWavToPcm16Mono16k(Buffer.from(await res.arrayBuffer()));
      // Hand it over in ~100 ms chunks so playback and barge-in stay responsive.
      for (let i = 0; i < pcm.length; i += 3200) yield pcm.subarray(i, Math.min(pcm.length, i + 3200));
    }
  }
}
