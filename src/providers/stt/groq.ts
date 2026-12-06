import type { SttAdapter, SttStream } from '../../types';
import { BYTES_PER_MS, wavFromPcm16 } from '../../util/pcm';

export interface GroqSttOptions {
  apiKey: string;
  model: string; // whisper-large-v3-turbo
  baseUrl?: string;
  /** Vocabulary hint for Whisper (max ~224 tokens): domain words it would otherwise mishear. */
  prompt?: string;
  language?: string;
  fetchImpl?: typeof fetch;
}

/** Segments Whisper itself rates as probably-not-speech are dropped (Whisper invents text on noise). */
const NO_SPEECH_LIMIT = 0.6;
/** Phrases Whisper is known to hallucinate on silence or noise. */
const HALLUCINATIONS = /^(thank you\.?|thanks for watching!?|you\.?|bye\.?|\.+)$/i;

/**
 * Groq Whisper (batch, OpenAI-compatible /audio/transcriptions). Whisper is not a streaming model,
 * so this adapter buffers the utterance and transcribes it once the VAD says the user stopped.
 * Groq runs it at ~200x real time, so a 3 s question comes back in roughly 150-400 ms.
 * There are no partial captions with this adapter: the caption appears when the turn ends.
 */
export class GroqStt implements SttAdapter {
  readonly name = 'groq';
  constructor(private readonly o: GroqSttOptions) {}

  start(_opts: { onPartial: (text: string) => void }): SttStream {
    const chunks: Buffer[] = [];
    const ctrl = new AbortController();
    let closed = false;
    const o = this.o;
    return {
      send: (pcm) => {
        if (!closed) chunks.push(pcm);
      },
      finalize: async () => {
        const pcm = Buffer.concat(chunks);
        if (pcm.length < 200 * BYTES_PER_MS) return ''; // under 0.2 s: nothing worth sending
        const form = new FormData();
        form.append('file', new Blob([new Uint8Array(wavFromPcm16(pcm))], { type: 'audio/wav' }), 'utterance.wav');
        form.append('model', o.model);
        form.append('response_format', 'verbose_json');
        form.append('temperature', '0');
        if (o.language) form.append('language', o.language);
        if (o.prompt) form.append('prompt', o.prompt);
        const f = o.fetchImpl ?? fetch;
        const res = await f(`${o.baseUrl ?? 'https://api.groq.com/openai/v1'}/audio/transcriptions`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${o.apiKey}` },
          body: form,
          signal: ctrl.signal,
        });
        if (!res.ok) throw new Error(`Groq STT HTTP ${res.status}: ${(await res.text().catch(() => '')).slice(0, 200)}`);
        const body = (await res.json()) as { text?: string; segments?: { text: string; no_speech_prob?: number }[] };
        const text = body.segments
          ? body.segments
              .filter((s) => (s.no_speech_prob ?? 0) < NO_SPEECH_LIMIT)
              .map((s) => s.text)
              .join('')
          : (body.text ?? '');
        const clean = text.replace(/\s+/g, ' ').trim();
        return HALLUCINATIONS.test(clean) ? '' : clean;
      },
      close: () => {
        closed = true;
        ctrl.abort();
      },
    };
  }
}
