import { loadConfig } from '../src/config';
import { VoiceSession } from '../src/session/session';
import { ToolExecutor } from '../src/tools/executor';
import { createTimeTool } from '../src/tools/timeTool';
import { MemoryBank } from '../src/memory/memoryBank';
import type { ToolDef } from '../src/types';
import { MockStt } from '../src/providers/stt/mock';
import { MockLlm } from '../src/providers/llm/mock';
import { MockTts } from '../src/providers/tts/mock';
import type { LlmAdapter, SessionRecord, SessionStore, SttAdapter, Transport, TtsAdapter } from '../src/types';
import { frames, silence, synthSpeechLike } from '../src/util/pcm';

export class MemoryStore implements SessionStore {
  readonly data = new Map<string, SessionRecord>();
  async save(rec: SessionRecord) {
    this.data.set(rec.session_id, JSON.parse(JSON.stringify(rec)));
  }
  async get(id: string) {
    return this.data.get(id) ?? null;
  }
}

export class FakeTransport implements Transport {
  json: any[] = [];
  audio: Array<{ seq: number; bytes: number }> = [];
  closed = false;
  sendJson(m: Record<string, unknown>) {
    this.json.push(m);
  }
  sendAudio(seq: number, pcm: Buffer) {
    this.audio.push({ seq, bytes: pcm.length });
  }
  close() {
    this.closed = true;
  }
  states(): string[] {
    return this.json.filter((m) => m.type === 'state').map((m) => m.state);
  }
  of(type: string): any[] {
    return this.json.filter((m) => m.type === type);
  }
}

export async function waitFor(pred: () => boolean, timeoutMs = 4000, label = 'condition'): Promise<void> {
  const t0 = Date.now();
  while (!pred()) {
    if (Date.now() - t0 > timeoutMs) throw new Error(`Timed out waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Faster-than-real-time feed: the VAD measures audio duration, not wall clock. */
export function feed(session: VoiceSession, pcm: Buffer): void {
  for (const f of frames(pcm)) session.onAudio(Buffer.from(f));
}
/** One spoken utterance followed by enough silence to end it. */
export function say(session: VoiceSession, ms = 800): void {
  feed(session, synthSpeechLike(ms));
  feed(session, silence(600));
}

export function lowNoise(ms: number): Buffer {
  const n = Math.round((ms / 1000) * 16000);
  const out = Buffer.alloc(n * 2);
  let seed = 12345;
  for (let i = 0; i < n; i++) {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    out.writeInt16LE(((seed % 400) - 200) | 0, i * 2); // +-200: well under the speech floor
  }
  return out;
}

export interface MakeOpts {
  stt?: SttAdapter;
  llm?: LlmAdapter;
  tts?: TtsAdapter;
  env?: Record<string, string>;
  store?: SessionStore;
  attach?: boolean;
  /** Extra tools, e.g. one that always fails. */
  tools?: ToolDef[];
  /** Give the session a (RAM-only) memory bank. */
  memory?: boolean;
}

/** A tool that always throws, to exercise the tool-error path. */
export const brokenTool: ToolDef = {
  spec: { name: 'lookup_record', description: 'Look up a record.', input_schema: { type: 'object', properties: {} } },
  run() {
    throw new Error('record system unavailable');
  },
};

export function makeSession(o: MakeOpts = {}) {
  const config = loadConfig({
    VAD_SILENCE_MS: '400',
    VAD_MIN_SPEECH_MS: '100',
    PLAYBACK_MARGIN_MS: '20',
    STT_TIMEOUT_MS: '1500',
    LLM_TIMEOUT_MS: '3000',
    TTS_TIMEOUT_MS: '2000',
    ...o.env,
  });
  const stt = o.stt ?? new MockStt({ finalizeDelayMs: 10 });
  const llm = o.llm ?? new MockLlm({ firstTokenDelayMs: 10, tokenDelayMs: 1 });
  const tts = o.tts ?? new MockTts({ firstChunkDelayMs: 10, chunkDelayMs: 1, msPerChar: 1 });
  const tools = new ToolExecutor([createTimeTool('UTC'), ...(o.tools ?? [])], 1000);
  const store = o.store ?? new MemoryStore();
  const memory = o.memory ? new MemoryBank({ llm, file: null, timeoutMs: 3000 }) : undefined;
  const session = new VoiceSession({ config, stt, llm, tts, tools, store, memory });
  const transport = new FakeTransport();
  if (o.attach !== false) session.attach(transport);
  return { session, transport, stt, llm: llm as MockLlm, tts, store: store as MemoryStore, config, tools, memory };
}
