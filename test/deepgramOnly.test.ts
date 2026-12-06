import { describe, expect, it } from 'vitest';
import { assertProviderKeys, loadConfig } from '../src/config';
import { prepareOllama } from '../src/providers/llm/ollamaCheck';
import { createProviders } from '../src/providers/registry';

describe('Default stack: Deepgram (speech) + local Ollama (brain)', () => {
  it('needs only DEEPGRAM_API_KEY', () => {
    const cfg = loadConfig({ DEEPGRAM_API_KEY: 'd' });
    expect([cfg.stt, cfg.llm, cfg.tts]).toEqual(['deepgram', 'ollama', 'deepgram']);
    expect(() => assertProviderKeys(cfg)).not.toThrow();
    const p = createProviders(cfg);
    expect([p.stt.name, p.llm.name, p.tts.name]).toEqual(['deepgram', 'openai', 'deepgram']);
  });

  it('without the key, asks for exactly one Deepgram key with a link', () => {
    expect(() => assertProviderKeys(loadConfig({}))).toThrow(/DEEPGRAM_API_KEY \(used for STT \+ TTS; free credit: https:\/\/console\.deepgram\.com\)/);
  });

  it('sends chat requests to the local Ollama OpenAI-compatible endpoint', async () => {
    let url = '';
    const fetchImpl = (async (u: string) => {
      url = u;
      return new Response('data: {"choices":[{"delta":{"content":"Hi."},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n', { status: 200 });
    }) as unknown as typeof fetch;
    const cfg = loadConfig({ DEEPGRAM_API_KEY: 'd', OLLAMA_MODEL: 'qwen2.5:3b' });
    const { OpenAiLlm } = await import('../src/providers/llm/openai');
    const llm = new OpenAiLlm({ apiKey: 'ollama', model: cfg.models.ollama, baseUrl: cfg.models.ollamaBaseUrl, fetchImpl });
    for await (const _ of llm.stream({ system: 's', messages: [{ role: 'user', content: 'hi' }], tools: [], signal: new AbortController().signal } as any)) void _;
    expect(url).toBe('http://localhost:11434/v1/chat/completions');
  });
});

describe('Ollama readiness check', () => {
  const tags = (names: string[]) =>
    (async (u: string) =>
      u.endsWith('/api/tags')
        ? new Response(JSON.stringify({ models: names.map((n) => ({ name: n, model: n })) }))
        : new Response('{}')) as unknown as typeof fetch;

  it('is ready when the model is downloaded', async () => {
    expect(await prepareOllama('http://localhost:11434/v1', 'qwen2.5:3b', true, tags(['qwen2.5:3b']))).toBeNull();
  });
  it('says which pull command to run when the model is missing', async () => {
    expect(await prepareOllama('http://localhost:11434/v1', 'qwen2.5:3b', false, tags(['llama3.2:latest']))).toMatch(/ollama pull qwen2\.5:3b/);
  });
  it('says how to install Ollama when it is not running', async () => {
    const down = (async () => {
      throw new Error('ECONNREFUSED');
    }) as unknown as typeof fetch;
    expect(await prepareOllama('http://localhost:11434/v1', 'qwen2.5:3b', false, down)).toMatch(/ollama\.com\/download/);
  });
});
