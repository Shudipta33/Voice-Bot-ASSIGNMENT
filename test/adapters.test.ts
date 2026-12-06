import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { WebSocketServer } from 'ws';
import type { AddressInfo } from 'node:net';
import { assertProviderKeys, loadConfig } from '../src/config';
import { createProviders } from '../src/providers/registry';
import { DeepgramStt } from '../src/providers/stt/deepgram';
import { DeepgramTts } from '../src/providers/tts/deepgram';
import { ElevenLabsTts } from '../src/providers/tts/elevenlabs';
import { CartesiaTts } from '../src/providers/tts/cartesia';
import { AnthropicLlm } from '../src/providers/llm/anthropic';
import { OpenAiLlm, toOpenAiMessages } from '../src/providers/llm/openai';
import { normalizeMessages } from '../src/providers/llm/messages';
import type { ChatMessage, LlmEvent } from '../src/types';
import { sleep } from './helpers';

// ---------------------------------------------------------------- Deepgram STT against a local fake server
describe('DeepgramStt adapter (fake Deepgram server)', () => {
  let wss: WebSocketServer;
  let url: string;
  let onConn: (sock: import('ws').WebSocket, req: import('http').IncomingMessage) => void = () => {};

  beforeAll(async () => {
    wss = new WebSocketServer({ port: 0 });
    await new Promise((r) => wss.once('listening', r));
    url = `ws://127.0.0.1:${(wss.address() as AddressInfo).port}/v1/listen`;
    wss.on('connection', (s, req) => onConn(s, req));
  });
  afterAll(() => new Promise<void>((r) => wss.close(() => r())));

  const result = (text: string, o: { final?: boolean; fromFinalize?: boolean } = {}) =>
    JSON.stringify({ type: 'Results', is_final: !!o.final, from_finalize: !!o.fromFinalize, channel: { alternatives: [{ transcript: text }] } });

  it('queues audio sent before the socket opens, authenticates, and returns the flushed transcript', async () => {
    const seen = { url: '', auth: '', bytes: 0, finalize: 0 };
    onConn = (sock, req) => {
      seen.url = req.url ?? '';
      seen.auth = String(req.headers.authorization);
      sock.on('message', (data, isBinary) => {
        if (isBinary) {
          seen.bytes += (data as Buffer).length;
          sock.send(result('what is the'));
        } else if (JSON.parse(data.toString()).type === 'Finalize') {
          seen.finalize++;
          sock.send(result('what is the status', { final: true, fromFinalize: true }));
        }
      });
    };
    const partials: string[] = [];
    const stream = new DeepgramStt({ apiKey: 'KEY', model: 'nova-3', url }).start({ onPartial: (t) => partials.push(t) });
    stream.send(Buffer.alloc(640)); // before open: must be queued, not lost
    stream.send(Buffer.alloc(640));
    const text = await stream.finalize();
    stream.close();

    expect(text).toBe('what is the status');
    expect(seen.bytes).toBe(1280);
    expect(seen.finalize).toBe(1);
    expect(seen.auth).toBe('Token KEY');
    expect(seen.url).toContain('encoding=linear16');
    expect(seen.url).toContain('sample_rate=16000');
    expect(seen.url).toContain('channels=1');
    expect(seen.url).toContain('interim_results=true');
    expect(partials).toContain('what is the');
  });

  it('resolves immediately when nothing is pending (all text already final)', async () => {
    onConn = (sock) => {
      sock.on('message', (_d, isBinary) => {
        if (isBinary) sock.send(result('already final', { final: true }));
      });
    };
    const stream = new DeepgramStt({ apiKey: 'k', model: 'm', url, finalizeGraceMs: 5000 }).start({ onPartial: () => {} });
    stream.send(Buffer.alloc(640));
    await sleep(150);
    const t0 = Date.now();
    expect(await stream.finalize()).toBe('already final');
    expect(Date.now() - t0).toBeLessThan(200); // did not wait for the 5 s grace
    stream.close();
  });

  it('does not wait forever for from_finalize (Deepgram does not guarantee it): falls back to interim after the grace', async () => {
    onConn = (sock) => {
      sock.on('message', (_d, isBinary) => {
        if (isBinary) sock.send(result('only interim text'));
      }); // never answers Finalize
    };
    const stream = new DeepgramStt({ apiKey: 'k', model: 'm', url, finalizeGraceMs: 120 }).start({ onPartial: () => {} });
    stream.send(Buffer.alloc(640));
    await sleep(100);
    const t0 = Date.now();
    expect(await stream.finalize()).toBe('only interim text');
    expect(Date.now() - t0).toBeGreaterThanOrEqual(100);
    stream.close();
  });

  it('returns an empty string for silence/noise (no results at all)', async () => {
    onConn = () => {};
    const stream = new DeepgramStt({ apiKey: 'k', model: 'm', url, finalizeGraceMs: 80 }).start({ onPartial: () => {} });
    stream.send(Buffer.alloc(640));
    expect(await stream.finalize()).toBe('');
    stream.close();
  });

  it('rejects when the connection fails', async () => {
    const stream = new DeepgramStt({ apiKey: 'k', model: 'm', url: 'ws://127.0.0.1:1/v1/listen' }).start({ onPartial: () => {} });
    await expect(stream.finalize()).rejects.toThrow(/Deepgram STT error/);
    stream.close();
  });

  it('close() settles a pending finalize', async () => {
    onConn = () => {};
    const stream = new DeepgramStt({ apiKey: 'k', model: 'm', url, finalizeGraceMs: 10_000 }).start({ onPartial: () => {} });
    const p = stream.finalize();
    stream.close();
    expect(await p).toBe('');
  });
});

// ---------------------------------------------------------------- TTS adapters with a fake fetch
function streamingResponse(chunks: Uint8Array[], status = 200): Response {
  const stream = new ReadableStream<Uint8Array>({
    start(c) {
      for (const ch of chunks) c.enqueue(ch);
      c.close();
    },
  });
  return new Response(stream, { status });
}
async function collect(it: AsyncIterable<Buffer>): Promise<Buffer[]> {
  const out: Buffer[] = [];
  for await (const c of it) out.push(c);
  return out;
}

describe('TTS adapters (fake fetch)', () => {
  it('Deepgram: requests raw 16 kHz linear16 and re-aligns chunks split mid-sample', async () => {
    let seen: { url: string; init: RequestInit } | null = null;
    const fetchImpl = (async (url: string, init: RequestInit) => {
      seen = { url, init };
      return streamingResponse([new Uint8Array(3), new Uint8Array(5), new Uint8Array(4)]); // 12 bytes, odd splits
    }) as unknown as typeof fetch;
    const tts = new DeepgramTts({ apiKey: 'KEY', model: 'aura-2-thalia-en', fetchImpl });
    const chunks = await collect(tts.synthesize('hello', new AbortController().signal));

    expect(chunks.every((c) => c.length % 2 === 0)).toBe(true);
    expect(chunks.reduce((n, c) => n + c.length, 0)).toBe(12);
    expect(seen!.url).toContain('encoding=linear16');
    expect(seen!.url).toContain('sample_rate=16000');
    expect(seen!.url).toContain('container=none');
    expect(seen!.url).toContain('model=aura-2-thalia-en');
    expect((seen!.init.headers as Record<string, string>).Authorization).toBe('Token KEY');
    expect(JSON.parse(String(seen!.init.body))).toEqual({ text: 'hello' });
  });

  it('ElevenLabs: requests pcm_16000 with the xi-api-key header', async () => {
    let seen: { url: string; init: RequestInit } | null = null;
    const fetchImpl = (async (url: string, init: RequestInit) => {
      seen = { url, init };
      return streamingResponse([new Uint8Array(640)]);
    }) as unknown as typeof fetch;
    const tts = new ElevenLabsTts({ apiKey: 'XI', voiceId: 'voice1', model: 'eleven_flash_v2_5', fetchImpl });
    const chunks = await collect(tts.synthesize('hi', new AbortController().signal));
    expect(chunks.length).toBe(1);
    expect(seen!.url).toContain('/v1/text-to-speech/voice1/stream');
    expect(seen!.url).toContain('output_format=pcm_16000');
    expect((seen!.init.headers as Record<string, string>)['xi-api-key']).toBe('XI');
    expect(JSON.parse(String(seen!.init.body))).toEqual({ text: 'hi', model_id: 'eleven_flash_v2_5' });
  });

  it('Cartesia: raw pcm_s16le @ 16 kHz, bearer auth and version header', async () => {
    let seen: { url: string; init: RequestInit } | null = null;
    const fetchImpl = (async (url: string, init: RequestInit) => {
      seen = { url, init };
      return streamingResponse([new Uint8Array(5), new Uint8Array(7)]);
    }) as unknown as typeof fetch;
    const tts = new CartesiaTts({ apiKey: 'CK', model: 'sonic-3.6', voiceId: 'v1', version: '2026-08-14', fetchImpl });
    const chunks = await collect(tts.synthesize('hello', new AbortController().signal));
    expect(chunks.every((c) => c.length % 2 === 0)).toBe(true);
    expect(seen!.url).toBe('https://api.cartesia.ai/tts/bytes');
    const h = seen!.init.headers as Record<string, string>;
    expect(h.Authorization).toBe('Bearer CK');
    expect(h['Cartesia-Version']).toBe('2026-08-14');
    expect(JSON.parse(String(seen!.init.body))).toMatchObject({
      model_id: 'sonic-3.6', transcript: 'hello', voice: { id: 'v1' },
      output_format: { container: 'raw', encoding: 'pcm_s16le', sample_rate: 16000 },
    });
  });

  it('both throw a readable error on HTTP failure', async () => {
    const bad = (async () => new Response('nope', { status: 401 })) as unknown as typeof fetch;
    await expect(collect(new DeepgramTts({ apiKey: 'k', model: 'm', fetchImpl: bad }).synthesize('x', new AbortController().signal))).rejects.toThrow(/HTTP 401/);
    await expect(
      collect(new ElevenLabsTts({ apiKey: 'k', voiceId: 'v', model: 'm', fetchImpl: bad }).synthesize('x', new AbortController().signal)),
    ).rejects.toThrow(/HTTP 401/);
  });
});

// ---------------------------------------------------------------- LLM adapters
async function drain(it: AsyncIterable<LlmEvent>): Promise<LlmEvent[]> {
  const out: LlmEvent[] = [];
  for await (const e of it) out.push(e);
  return out;
}
const TOOLS = [{ name: 'lookup_record', description: 'd', input_schema: { type: 'object', properties: {} } }];

describe('AnthropicLlm adapter (fake client)', () => {
  it('maps text deltas and streamed tool_use JSON to neutral events', async () => {
    let params: any;
    const events = [
      { type: 'content_block_start', content_block: { type: 'text', text: '' } },
      { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Let me ' } },
      { type: 'content_block_delta', delta: { type: 'text_delta', text: 'check.' } },
      { type: 'content_block_stop' },
      { type: 'content_block_start', content_block: { type: 'tool_use', id: 'tu_1', name: 'lookup_record' } },
      { type: 'content_block_delta', delta: { type: 'input_json_delta', partial_json: '{"rec' } },
      { type: 'content_block_delta', delta: { type: 'input_json_delta', partial_json: 'ord_id":"4821"}' } },
      { type: 'content_block_stop' },
      { type: 'message_delta', delta: { stop_reason: 'tool_use' } },
    ];
    const client = {
      messages: {
        create: async (p: unknown) => {
          params = p;
          return (async function* () {
            for (const e of events) yield e;
          })();
        },
      },
    };
    const llm = new AnthropicLlm({ model: 'claude-haiku-5-5', client });
    const out = await drain(llm.stream({ system: 'sys', messages: [{ role: 'user', content: 'hi' }], tools: TOOLS, signal: new AbortController().signal }));

    expect(out).toEqual([
      { type: 'text', delta: 'Let me ' },
      { type: 'text', delta: 'check.' },
      { type: 'tool_use', id: 'tu_1', name: 'lookup_record', input: { record_id: '4821' } },
      { type: 'done', stop: 'tool_use' },
    ]);
    expect(params).toMatchObject({ model: 'claude-haiku-5-5', stream: true, system: 'sys', max_tokens: 300 });
    expect(params.tools[0].name).toBe('lookup_record');
  });

  it('a tool call with no arguments yields an empty input object', async () => {
    const client = {
      messages: {
        create: async () =>
          (async function* () {
            yield { type: 'content_block_start', content_block: { type: 'tool_use', id: 'x', name: 'lookup_record' } };
            yield { type: 'content_block_stop' };
            yield { type: 'message_delta', delta: { stop_reason: 'tool_use' } };
          })(),
      },
    };
    const out = await drain(new AnthropicLlm({ model: 'm', client }).stream({ system: '', messages: [], tools: TOOLS, signal: new AbortController().signal }));
    expect(out[0]).toEqual({ type: 'tool_use', id: 'x', name: 'lookup_record', input: {} });
  });
});

describe('OpenAiLlm adapter (fake fetch)', () => {
  const sse = (parts: string[]) =>
    (async () => {
      const enc = new TextEncoder();
      return new Response(
        new ReadableStream({
          start(c) {
            for (const p of parts) c.enqueue(enc.encode(p));
            c.close();
          },
        }),
      );
    }) as unknown as typeof fetch;

  it('parses SSE split across chunk boundaries, including streamed tool-call arguments', async () => {
    const lines = [
      'data: {"choices":[{"delta":{"content":"Let me "}}]}\n\n',
      'data: {"choices":[{"delta":{"content":"check."}}]}\n\n',
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","function":{"name":"lookup_record","arguments":"{\\"rec"}}]}}]}\n\n',
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"ord_id\\":\\"7730\\"}"}}]}}]}\n\n',
      'data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}]}\n\n',
      'data: [DONE]\n\n',
    ];
    // Re-slice the byte stream at awkward places (mid-line).
    const joined = lines.join('');
    const parts = [joined.slice(0, 17), joined.slice(17, 140), joined.slice(140)];
    const llm = new OpenAiLlm({ apiKey: 'k', model: 'm', baseUrl: 'http://x', fetchImpl: sse(parts) });
    const out = await drain(llm.stream({ system: 's', messages: [{ role: 'user', content: 'q' }], tools: TOOLS, signal: new AbortController().signal }));
    expect(out).toEqual([
      { type: 'text', delta: 'Let me ' },
      { type: 'text', delta: 'check.' },
      { type: 'tool_use', id: 'call_1', name: 'lookup_record', input: { record_id: '7730' } },
      { type: 'done', stop: 'tool_use' },
    ]);
  });

  it('converts neutral messages (tool_use / tool_result) to the OpenAI wire format', () => {
    const msgs: ChatMessage[] = [
      { role: 'user', content: 'look up record 4821' },
      { role: 'assistant', content: [{ type: 'text', text: 'Checking.' }, { type: 'tool_use', id: 'c1', name: 'lookup_record', input: { record_id: '4821' } }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'c1', content: '{"ok":true}' }, { type: 'text', text: 'and the LD?' }] },
    ];
    const out = toOpenAiMessages('SYS', msgs);
    expect(out[0]).toEqual({ role: 'system', content: 'SYS' });
    expect(out[2]).toMatchObject({ role: 'assistant', content: 'Checking.', tool_calls: [{ id: 'c1', function: { name: 'lookup_record', arguments: '{"record_id":"4821"}' } }] });
    expect(out[3]).toEqual({ role: 'tool', tool_call_id: 'c1', content: '{"ok":true}' });
    expect(out[4]).toEqual({ role: 'user', content: 'and the LD?' });
  });
});

describe('normalizeMessages', () => {
  it('merges consecutive same-role messages and keeps tool_result first', () => {
    const msgs: ChatMessage[] = [
      { role: 'user', content: 'q1' },
      { role: 'assistant', content: [{ type: 'tool_use', id: 't', name: 'n', input: {} }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't', content: '{}' }] },
      { role: 'user', content: 'interrupted, next question' },
    ];
    const out = normalizeMessages(msgs);
    expect(out.map((m) => m.role)).toEqual(['user', 'assistant', 'user']);
    const last = out[2].content as any[];
    expect(last[0].type).toBe('tool_result');
    expect(last[1]).toEqual({ type: 'text', text: 'interrupted, next question' });
  });

  it('merges two plain user messages', () => {
    const out = normalizeMessages([{ role: 'user', content: 'a' }, { role: 'user', content: 'b' }]);
    expect(out).toHaveLength(1);
    expect(JSON.stringify(out[0].content)).toContain('a');
    expect(JSON.stringify(out[0].content)).toContain('b');
  });
});

// ---------------------------------------------------------------- config + registry = provider swap
describe('config and provider registry', () => {
  it('swapping TTS is a config change', () => {
    const base = { STT_PROVIDER: 'mock', LLM_PROVIDER: 'mock', DEEPGRAM_API_KEY: 'a', ELEVENLABS_API_KEY: 'b' };
    expect(createProviders(loadConfig({ ...base, TTS_PROVIDER: 'deepgram' })).tts.name).toBe('deepgram');
    expect(createProviders(loadConfig({ ...base, TTS_PROVIDER: 'elevenlabs' })).tts.name).toBe('elevenlabs');
    expect(createProviders(loadConfig({ ...base, TTS_PROVIDER: 'mock' })).tts.name).toBe('mock');
    expect(createProviders(loadConfig({ ...base, TTS_PROVIDER: 'cartesia', CARTESIA_API_KEY: 'c' })).tts.name).toBe('cartesia');
    expect(createProviders(loadConfig({ ...base, LLM_PROVIDER: 'groq', GROQ_API_KEY: 'g' })).llm.name).toBe('openai');
  });

  it('fails fast with a readable message when a selected provider has no key', () => {
    const cfg = loadConfig({ STT_PROVIDER: 'deepgram', LLM_PROVIDER: 'anthropic', TTS_PROVIDER: 'elevenlabs' });
    expect(() => assertProviderKeys(cfg)).toThrow(/DEEPGRAM_API_KEY[\s\S]*ANTHROPIC_API_KEY[\s\S]*ELEVENLABS_API_KEY/);
  });

  it('rejects bad values', () => {
    expect(() => loadConfig({ TTS_PROVIDER: 'nope' })).toThrow(/TTS_PROVIDER/);
    expect(() => loadConfig({ VAD_SILENCE_MS: 'abc' })).toThrow(/VAD_SILENCE_MS/);
  });
});
