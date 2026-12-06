import { describe, expect, it } from 'vitest';
import { assertProviderKeys, loadConfig } from '../src/config';
import { createProviders } from '../src/providers/registry';
import { GroqStt } from '../src/providers/stt/groq';
import { GroqTts, splitForTts } from '../src/providers/tts/groq';
import { BYTES_PER_MS, decodeWavToPcm16Mono16k, synthSpeechLike, wavFromPcm16At } from '../src/util/pcm';

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

describe('Groq Whisper STT (batch)', () => {
  it('posts a 16 kHz WAV with model, prompt and language; keeps only confident speech segments', async () => {
    let seen: { url: string; auth: string; form: FormData } | null = null;
    const fetchImpl = (async (url: string, init: RequestInit) => {
      seen = { url, auth: (init.headers as Record<string, string>).Authorization, form: init.body as FormData };
      return json({ text: 'x', segments: [{ text: " What's the weather like in Patiala?", no_speech_prob: 0.02 }, { text: ' Thank you.', no_speech_prob: 0.9 }] });
    }) as unknown as typeof fetch;
    const stt = new GroqStt({ apiKey: 'k', model: 'whisper-large-v3-turbo', prompt: 'Patiala, ROS', language: 'en', fetchImpl });
    const s = stt.start({ onPartial: () => {} });
    s.send(synthSpeechLike(800));
    expect(await s.finalize()).toBe("What's the weather like in Patiala?");
    expect(seen!.url).toBe('https://api.groq.com/openai/v1/audio/transcriptions');
    expect(seen!.auth).toBe('Bearer k');
    expect(seen!.form.get('model')).toBe('whisper-large-v3-turbo');
    expect(seen!.form.get('prompt')).toBe('Patiala, ROS');
    expect(seen!.form.get('language')).toBe('en');
    const file = seen!.form.get('file') as Blob;
    const head = Buffer.from(await file.arrayBuffer());
    expect(head.toString('ascii', 0, 4)).toBe('RIFF');
    expect(head.readUInt32LE(24)).toBe(16000);
  });

  it('returns empty text for very short audio and for known silence hallucinations', async () => {
    const fetchImpl = (async () => json({ text: 'Thank you.' })) as unknown as typeof fetch;
    const stt = new GroqStt({ apiKey: 'k', model: 'm', fetchImpl });
    const short = stt.start({ onPartial: () => {} });
    short.send(Buffer.alloc(100 * BYTES_PER_MS));
    expect(await short.finalize()).toBe('');
    const noise = stt.start({ onPartial: () => {} });
    noise.send(synthSpeechLike(600));
    expect(await noise.finalize()).toBe('');
  });

  it('throws a readable error on HTTP failure', async () => {
    const fetchImpl = (async () => new Response('invalid api key', { status: 401 })) as unknown as typeof fetch;
    const s = new GroqStt({ apiKey: 'bad', model: 'm', fetchImpl }).start({ onPartial: () => {} });
    s.send(synthSpeechLike(600));
    await expect(s.finalize()).rejects.toThrow(/Groq STT HTTP 401/);
  });
});

describe('Groq Orpheus TTS', () => {
  it('splits long text under the 200-character limit at natural breaks', () => {
    const long = 'A PID controller keeps a system at its target by looking at the error now, how it has added up over time, and how fast it is changing. Robots, drones and ovens all use one, and tuning the three gains is most of the work.';
    const parts = splitForTts(long);
    expect(parts.length).toBeGreaterThan(1);
    for (const p of parts) expect(p.length).toBeLessThanOrEqual(190);
    expect(parts.join(' ')).toBe(long);
  });

  it('decodes a 24 kHz WAV reply to 16 kHz PCM16 and sends model, voice and input', async () => {
    const src = Buffer.alloc(24000 * 2); // 1 s at 24 kHz
    for (let i = 0; i < 24000; i++) src.writeInt16LE(Math.round(Math.sin(i / 10) * 8000), i * 2);
    let body: any = null;
    const fetchImpl = (async (_u: string, init: RequestInit) => {
      body = JSON.parse(String(init.body));
      return new Response(new Uint8Array(wavFromPcm16At(src, 24000)), { status: 200 });
    }) as unknown as typeof fetch;
    const tts = new GroqTts({ apiKey: 'k', model: 'canopylabs/orpheus-v1-english', voice: 'troy', fetchImpl });
    const chunks: Buffer[] = [];
    for await (const c of tts.synthesize('Hello there.', new AbortController().signal)) chunks.push(c);
    const pcm = Buffer.concat(chunks);
    expect(body).toMatchObject({ model: 'canopylabs/orpheus-v1-english', voice: 'troy', input: 'Hello there.', response_format: 'wav' });
    expect(pcm.length).toBe(16000 * 2); // resampled to exactly 1 s at 16 kHz
  });

  it('mentions the terms step when Groq refuses for unaccepted model terms', async () => {
    const fetchImpl = (async () => new Response('{"error":{"message":"model requires terms acceptance"}}', { status: 400 })) as unknown as typeof fetch;
    const tts = new GroqTts({ apiKey: 'k', model: 'm', voice: 'v', fetchImpl });
    const run = async () => {
      for await (const _ of tts.synthesize('Hi.', new AbortController().signal)) void _;
    };
    await expect(run()).rejects.toThrow(/accept the model terms/);
  });
});

describe('WAV decoding', () => {
  it('mixes stereo down and handles a streamed WAV with an unknown data size', () => {
    const stereo = Buffer.alloc(16000 * 4);
    for (let i = 0; i < 16000; i++) {
      stereo.writeInt16LE(1000, i * 4);
      stereo.writeInt16LE(3000, i * 4 + 2);
    }
    const wav = wavFromPcm16At(stereo, 16000, 2);
    wav.writeUInt32LE(0xffffffff, 40);
    const out = decodeWavToPcm16Mono16k(wav);
    expect(out.length).toBe(16000 * 2);
    expect(Math.abs(out.readInt16LE(200) - 2000)).toBeLessThanOrEqual(1);
  });
});

describe('Groq stack', () => {
  it('one GROQ_API_KEY runs STT, LLM and TTS', () => {
    const cfg = loadConfig({ GROQ_API_KEY: 'k', STT_PROVIDER: 'groq', LLM_PROVIDER: 'groq', TTS_PROVIDER: 'groq' });
    expect([cfg.stt, cfg.llm, cfg.tts]).toEqual(['groq', 'groq', 'groq']);
    expect(() => assertProviderKeys(cfg)).not.toThrow();
    const p = createProviders(cfg);
    expect([p.stt.name, p.tts.name]).toEqual(['groq', 'groq']);
  });

  it('without a key the error says where to get one', () => {
    expect(() => assertProviderKeys(loadConfig({ STT_PROVIDER: 'groq', LLM_PROVIDER: 'groq', TTS_PROVIDER: 'groq' }))).toThrow(/console\.groq\.com\/keys/);
  });
});

describe('Plan B: Deepgram + Gemini', () => {
  it('runs with a Deepgram key and a Gemini key, no Groq', () => {
    const cfg = loadConfig({ STT_PROVIDER: 'deepgram', LLM_PROVIDER: 'gemini', TTS_PROVIDER: 'deepgram', DEEPGRAM_API_KEY: 'd', GEMINI_API_KEY: 'g' });
    expect(() => assertProviderKeys(cfg)).not.toThrow();
    const p = createProviders(cfg);
    expect([p.stt.name, p.tts.name]).toEqual(['deepgram', 'deepgram']);
  });
  it('asks for the Gemini key with a link when it is missing', () => {
    const cfg = loadConfig({ STT_PROVIDER: 'deepgram', LLM_PROVIDER: 'gemini', TTS_PROVIDER: 'deepgram', DEEPGRAM_API_KEY: 'd' });
    expect(() => assertProviderKeys(cfg)).toThrow(/aistudio\.google\.com\/apikey/);
  });
});
