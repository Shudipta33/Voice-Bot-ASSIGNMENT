// Shared contracts. The pipeline only ever talks to these interfaces,
// never to a vendor SDK, so swapping a provider = config + one new adapter.

export type SessionState = 'IDLE' | 'LISTENING' | 'THINKING' | 'SPEAKING' | 'ENDED';
export type EndReason = 'user_ended' | 'silence_timeout' | 'max_duration' | 'ws_closed' | 'never_connected';

// ---------- STT ----------
export interface SttStream {
  /** Push 16 kHz mono PCM16 audio. Safe to call before the connection is open (buffered). */
  send(pcm: Buffer): void;
  /** Flush and resolve with the final transcript of the utterance ('' if nothing recognised). */
  finalize(): Promise<string>;
  /** Release resources. Must settle any pending finalize(). */
  close(): void;
}
export interface SttAdapter {
  readonly name: string;
  /** Synchronous: the connection opens in the background. Errors surface from finalize(). */
  start(opts: { onPartial: (text: string) => void }): SttStream;
}

// ---------- LLM ----------
export type TextBlock = { type: 'text'; text: string };
export type ToolUseBlock = { type: 'tool_use'; id: string; name: string; input: Record<string, unknown> };
export type ToolResultBlock = { type: 'tool_result'; tool_use_id: string; content: string; is_error?: boolean };
export type ContentBlock = TextBlock | ToolUseBlock | ToolResultBlock;
export interface ChatMessage {
  role: 'user' | 'assistant';
  content: string | ContentBlock[];
}
export interface ToolSpec {
  name: string;
  description: string;
  input_schema: Record<string, unknown>;
}
export type LlmEvent =
  | { type: 'text'; delta: string }
  | { type: 'tool_use'; id: string; name: string; input: Record<string, unknown> }
  | { type: 'done'; stop: 'end' | 'tool_use' | 'other' };
export interface LlmRequest {
  system: string;
  messages: ChatMessage[];
  tools: ToolSpec[];
  signal: AbortSignal;
}
export interface LlmAdapter {
  readonly name: string;
  stream(req: LlmRequest): AsyncIterable<LlmEvent>;
}

// ---------- TTS ----------
export interface TtsAdapter {
  readonly name: string;
  /** Output is ALWAYS raw PCM16 LE, mono, 16 kHz. Adapters must request/convert to this. */
  synthesize(text: string, signal: AbortSignal): AsyncIterable<Buffer>;
}

// ---------- Transport (what the session needs from a socket) ----------
export interface Transport {
  sendJson(msg: Record<string, unknown>): void;
  /** Binary frame = [uint32 BE turn_seq][PCM16 LE bytes]. */
  sendAudio(turnSeq: number, pcm: Buffer): void;
  close(): void;
}

// ---------- Persistence ----------
export interface ToolCallRecord {
  name: string;
  input: Record<string, unknown>;
  result?: unknown;
  error?: string;
  duration_ms: number;
}
export interface TurnRecord {
  turn_id: string;
  role: 'user' | 'agent';
  text: string;
  interrupted: boolean;
  tool_calls: ToolCallRecord[];
}
export interface TurnMetrics {
  turn_id: string;
  vad_end_ms: number | null; // last speech frame -> VAD declares end of utterance
  stt_final_ms: number | null; // VAD end -> final transcript
  llm_first_token_ms: number | null; // final transcript -> first LLM token
  tts_first_audio_ms: number | null; // first TTS request -> first audio chunk
  total_ms: number | null; // last speech frame -> first agent audio byte sent (spec metric)
  answer_ms: number | null; // like total_ms but for the first audio of the FINAL answer (differs on tool turns)
  had_tool: boolean;
  tool_ms: number;
}
export interface ErrorRecord {
  stage: string;
  code: string;
  message: string;
  timestamp: string;
}
export interface SessionRecord {
  session_id: string;
  started_at: string;
  ended_at: string | null;
  end_reason: EndReason | null;
  config: Record<string, unknown>;
  turns: TurnRecord[];
  metrics: TurnMetrics[];
  errors: ErrorRecord[];
}
export interface SessionStore {
  save(rec: SessionRecord): Promise<void>;
  get(id: string): Promise<SessionRecord | null>;
}

// ---------- Tools ----------
export interface ToolDef {
  spec: ToolSpec;
  run(input: Record<string, unknown>): Promise<unknown> | unknown;
}
