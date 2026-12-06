import { randomUUID } from 'node:crypto';
import { PROMPT_VERSION, type AppConfig } from '../config';
import type {
  ChatMessage,
  EndReason,
  LlmAdapter,
  SessionRecord,
  SessionState,
  SessionStore,
  SttAdapter,
  SttStream,
  ToolCallRecord,
  ToolResultBlock,
  ToolUseBlock,
  Transport,
  TtsAdapter,
  TurnMetrics,
} from '../types';
import { ToolExecutor } from '../tools/executor';
import { EnergyVad, type Vad, type VadEvent } from '../vad/energyVad';
import { SentenceBuffer, cleanForSpeech } from '../pipeline/sentenceBuffer';
import { normalizeMessages } from '../providers/llm/messages';
import { AsyncQueue, TimeoutError, childController, firstItemTimeout, sleep, withTimeout } from '../util/async';
import { BYTES_PER_MS } from '../util/pcm';
import { silentLogger, type Logger } from '../util/log';
import type { MemoryBank } from '../memory/memoryBank';
import { transition, type SessionEvent } from './stateMachine';

export interface SessionDeps {
  config: AppConfig;
  stt: SttAdapter;
  llm: LlmAdapter;
  tts: TtsAdapter;
  tools: ToolExecutor;
  store: SessionStore;
  /** Shared long-term memory (summary, keywords, facts). Optional so tests can leave it out. */
  memory?: MemoryBank;
  vad?: Vad;
  now?: () => number;
  log?: Logger;
  id?: string;
  onEnded?: (s: VoiceSession) => void;
}

interface Utterance {
  stt: SttStream;
  cancelled: boolean;
}

interface SentenceTiming {
  text: string;
  startMs: number; // position on this turn's audio timeline
  endMs: number;
  round: number;
}

/** Everything that belongs to one user->agent exchange. Aborting `abort` cancels LLM, TTS and STT for it. */
class Turn {
  readonly abort = new AbortController();
  turnId: string | null = null;
  turnSeq = 0;
  utt: Utterance | null = null;
  userRecorded = false;
  userText = '';

  times: {
    lastSpeechAt: number;
    vadEndAt: number;
    sttFinalAt?: number;
    llmFirstTokenAt?: number;
    ttsRequestAt?: number;
    firstAudioAt?: number;
    toolMs: number;
  };
  hadTool = false;
  toolCalls: ToolCallRecord[] = [];

  round = 0;
  currentRound = 0;
  finalRound = -1;
  finalText: string | undefined;
  roundFirstAudio = new Map<number, number>();

  sentences: SentenceTiming[] = [];
  audioMs = 0;
  playEndAt = 0; // when the client should finish playing everything sent so far
  hadAudio = false;
  ttsFailed = false;
  queue: AsyncQueue<{ text: string; round: number }> | null = null;
  consumer: Promise<void> | null = null;
  finishTimer?: NodeJS.Timeout;

  constructor(now: number, lastSpeechAt = now, vadEndAt = now) {
    this.times = { lastSpeechAt, vadEndAt, toolMs: 0 };
  }
  get signal(): AbortSignal {
    return this.abort.signal;
  }
}

/**
 * One call. Owns the state machine, the history, and the whole pipeline for that call.
 * It talks to the outside world only through `Transport` and the adapter interfaces.
 */
export class VoiceSession {
  readonly id: string;
  state: SessionState = 'IDLE';
  readonly record: SessionRecord;

  private history: ChatMessage[] = [];
  private transport: Transport | null = null;
  private readonly vad: Vad;
  private readonly now: () => number;
  private readonly log: Logger;
  private utt: Utterance | null = null;
  private turn: Turn | null = null;
  private turnCounter = 0;
  private lastActivityAt: number;
  private timers: NodeJS.Timeout[] = [];
  private ending = false;
  private persistChain: Promise<void> = Promise.resolve();
  private unsubMemory: (() => void) | null = null;

  constructor(private readonly deps: SessionDeps) {
    const c = deps.config;
    this.id = deps.id ?? randomUUID();
    this.now = deps.now ?? (() => performance.now());
    this.log = (deps.log ?? silentLogger).child(this.id.slice(0, 8));
    this.vad = deps.vad ?? new EnergyVad(c.vad);
    this.lastActivityAt = this.now();
    this.record = {
      session_id: this.id,
      started_at: new Date().toISOString(),
      ended_at: null,
      end_reason: null,
      config: {
        providers: { stt: deps.stt.name, llm: deps.llm.name, tts: deps.tts.name },
        models: c.models,
        prompt_version: PROMPT_VERSION,
        vad: c.vad,
        max_call_ms: c.maxCallMs,
        silence_timeout_ms: c.silenceTimeoutMs,
      },
      turns: [],
      metrics: [],
      errors: [],
    };
  }

  // ------------------------------------------------------------------ lifecycle

  /** Called when the WebSocket opens. IDLE -> LISTENING. */
  attach(transport: Transport): void {
    if (this.state !== 'IDLE') throw new Error(`Session ${this.id} already started`);
    const c = this.deps.config;
    this.transport = transport;
    this.fire('START');
    if (this.deps.memory) {
      this.send({ type: 'memory', status: 'ready', memory: this.deps.memory.get() });
      this.unsubMemory = this.deps.memory.subscribe((memory, status) => this.send({ type: 'memory', status, memory }));
    }
    this.lastActivityAt = this.now();

    const max = setTimeout(() => void this.endWithGoodbye('max_duration'), c.maxCallMs);
    const poll = setInterval(
      () => {
        if (this.state === 'LISTENING' && !this.utt && this.now() - this.lastActivityAt > c.silenceTimeoutMs) {
          void this.endWithGoodbye('silence_timeout');
        }
      },
      Math.max(20, Math.min(1000, c.silenceTimeoutMs / 4)),
    );
    max.unref();
    poll.unref();
    this.timers.push(max, poll);
    void this.persist();
  }

  /** The socket dropped. Mark ended and keep the transcript. */
  onSocketClosed(): void {
    this.transport = null;
    void this.finalize('ws_closed');
  }

  /** A session that was created but never connected. */
  abandon(): Promise<void> {
    return this.finalize('never_connected');
  }

  snapshot(): SessionRecord {
    return JSON.parse(JSON.stringify(this.record));
  }

  // ------------------------------------------------------------------ inbound

  onClientEvent(msg: { type?: string; turn_id?: string; played_ms?: number }): void {
    switch (msg.type) {
      case 'interrupt':
        // Ignore stale interrupts that refer to a turn we have already moved past.
        if (this.state === 'SPEAKING' && this.turn && msg.turn_id === this.turn.turnId) {
          this.cancelTurn('client', typeof msg.played_ms === 'number' ? msg.played_ms : undefined);
        }
        break;
      case 'end_call':
        void this.finalize('user_ended');
        break;
      default:
        this.log.debug(`ignored client event ${String(msg.type)}`);
    }
  }

  /** PCM16 mono 16 kHz from the microphone. */
  onAudio(frame: Buffer): void {
    if (this.ending || this.state === 'IDLE' || this.state === 'ENDED') return;
    const f = frame.length % 2 ? frame.subarray(0, frame.length - 1) : frame;
    if (f.length === 0) return;

    const events = this.vad.push(f, this.now());
    let started = false;
    for (const ev of events) {
      if (ev.type === 'speech_start') {
        started = true;
        this.onSpeechStart(ev);
      } else {
        this.onSpeechEnd(ev);
      }
    }
    // The start event's pre-roll already contains this frame; otherwise forward it.
    if (!started && this.utt) this.utt.stt.send(f);
  }

  // ------------------------------------------------------------------ VAD events

  private onSpeechStart(ev: Extract<VadEvent, { type: 'speech_start' }>): void {
    this.lastActivityAt = this.now();
    this.deps.memory?.pause(); // the live reply gets the model first
    // Speech while the agent talks or thinks = barge-in. (A client `interrupt` may already have handled it.)
    if (this.state === 'SPEAKING' || this.state === 'THINKING') this.cancelTurn('server_vad');
    if (this.state !== 'LISTENING') return;

    const utt: Utterance = { stt: undefined as unknown as SttStream, cancelled: false };
    utt.stt = this.deps.stt.start({
      onPartial: (text) => {
        if (!utt.cancelled) this.send({ type: 'transcript_partial', text });
      },
    });
    utt.stt.send(ev.preroll);
    this.utt = utt;
  }

  private onSpeechEnd(ev: Extract<VadEvent, { type: 'speech_end' }>): void {
    const utt = this.utt;
    if (!utt || this.state !== 'LISTENING') return;
    this.utt = null;

    const turn = new Turn(this.now(), ev.lastSpeechAt, ev.at);
    turn.utt = utt;
    this.turn = turn;
    this.fire('SPEECH_ENDED'); // -> THINKING
    void this.runTurn(turn, utt);
  }

  // ------------------------------------------------------------------ turn pipeline

  private async runTurn(turn: Turn, utt: Utterance): Promise<void> {
    const c = this.deps.config;
    try {
      let text: string;
      try {
        text = await withTimeout(utt.stt.finalize(), c.sttTimeoutMs, 'stt');
      } catch (err) {
        utt.stt.close();
        if (turn.signal.aborted) return;
        return await this.stageError(turn, 'stt', err);
      }
      utt.stt.close();
      if (turn.signal.aborted) return;
      turn.times.sttFinalAt = this.now();

      text = text.trim();
      if (!text) {
        // Noise-only / unrecognised: no LLM call, back to listening.
        this.turn = null;
        this.fire('EMPTY_UTTERANCE');
        return;
      }

      this.ensureTurnId(turn);
      turn.userRecorded = true;
      turn.userText = text;
      this.send({ type: 'transcript_final', text, turn_id: turn.turnId });
      this.history.push({ role: 'user', content: text });
      this.record.turns.push({ turn_id: turn.turnId!, role: 'user', text, interrupted: false, tool_calls: [] });
      await this.respond(turn);
    } catch (err) {
      if (!turn.signal.aborted) await this.stageError(turn, 'pipeline', err);
    }
  }

  private async respond(turn: Turn): Promise<void> {
    const c = this.deps.config;
    const sb = new SentenceBuffer();
    let finalText = '';

    try {
      for (let round = 0; round < c.maxToolRounds; round++) {
        turn.round = round;
        const ctl = childController(turn.signal);
        const toolUses: ToolUseBlock[] = [];
        let roundText = '';

        const events = firstItemTimeout(
          this.deps.llm.stream({
            system: c.systemPrompt + (this.deps.memory?.promptBlock() ?? ''),
            messages: normalizeMessages(this.history),
            tools: this.deps.tools.specs(),
            signal: ctl.signal,
          }),
          c.llmTimeoutMs,
          'llm',
          () => ctl.abort(),
        );

        for await (const ev of events) {
          if (turn.signal.aborted) return;
          if (ev.type === 'text') {
            if (turn.times.llmFirstTokenAt === undefined) turn.times.llmFirstTokenAt = this.now();
            roundText += ev.delta;
            for (const s of sb.push(ev.delta)) this.say(turn, s, round);
          } else if (ev.type === 'tool_use') {
            toolUses.push({ type: 'tool_use', id: ev.id, name: ev.name, input: ev.input });
          }
        }
        const tail = sb.flush();
        if (tail) this.say(turn, tail, round);
        if (turn.signal.aborted) return;

        if (toolUses.length === 0) {
          finalText = roundText.trim();
          turn.finalRound = round;
          break;
        }

        // Tool round: the filler sentence ("Let me check that.") is already on its way to TTS.
        turn.hadTool = true;
        const results = await Promise.all(toolUses.map((tu) => this.runTool(turn, tu)));
        if (turn.signal.aborted) return;
        const assistantBlocks: ChatMessage['content'] = [
          ...(roundText.trim() ? [{ type: 'text' as const, text: roundText.trim() }] : []),
          ...toolUses,
        ];
        // Appended together so history never holds a tool_use without its tool_result.
        this.history.push({ role: 'assistant', content: assistantBlocks });
        this.history.push({ role: 'user', content: results });
      }
    } catch (err) {
      if (turn.signal.aborted) return;
      return await this.stageError(turn, 'llm', err);
    }

    if (!turn.queue) {
      return await this.stageError(turn, 'llm', new Error('LLM returned no text'));
    }
    turn.finalText = finalText;
    await this.finishSpeech(turn);
  }

  private async runTool(turn: Turn, tu: ToolUseBlock): Promise<ToolResultBlock> {
    // UI-only event: lets the client show the tool call while it runs (not used for any logic).
    this.send({ type: 'tool_call', turn_id: turn.turnId, id: tu.id, name: tu.name, input: tu.input, state: 'running' });
    const outcome = await this.deps.tools.execute(tu.name, tu.input);
    this.send({
      type: 'tool_call',
      turn_id: turn.turnId,
      id: tu.id,
      name: tu.name,
      input: tu.input,
      state: outcome.ok ? 'done' : 'error',
      result: outcome.ok ? outcome.result : undefined,
      error: outcome.ok ? undefined : outcome.error,
      ms: Math.round(outcome.ms),
    });
    turn.times.toolMs += outcome.ms;
    turn.toolCalls.push({
      name: tu.name,
      input: tu.input,
      result: outcome.ok ? outcome.result : undefined,
      error: outcome.ok ? undefined : outcome.error,
      duration_ms: outcome.ms,
    });
    if (!outcome.ok) this.recordError('tool', new Error(outcome.error), 'tool_failed');
    return {
      type: 'tool_result',
      tool_use_id: tu.id,
      content: JSON.stringify(outcome.ok ? outcome.result : { error: outcome.error }),
      is_error: !outcome.ok,
    };
  }

  // ------------------------------------------------------------------ speaking

  /** Queue a sentence for TTS. The consumer starts on the first sentence, so TTS never waits for the full reply. */
  private say(turn: Turn, text: string, round: number): void {
    if (!turn.queue) {
      turn.queue = new AsyncQueue();
      turn.consumer = this.consumeSpeech(turn);
    }
    turn.queue.push({ text, round });
  }

  private async consumeSpeech(turn: Turn): Promise<void> {
    const c = this.deps.config;
    for await (const item of turn.queue!) {
      if (turn.signal.aborted) return;
      this.ensureTurnId(turn);
      const timing: SentenceTiming = { text: item.text, startMs: turn.audioMs, endMs: turn.audioMs, round: item.round };
      turn.sentences.push(timing);
      turn.currentRound = item.round;
      this.send({ type: 'agent_text', text: item.text, turn_id: turn.turnId });

      const speakable = cleanForSpeech(item.text);
      if (!speakable || turn.ttsFailed) continue; // caption only

      const ctl = childController(turn.signal);
      try {
        if (turn.times.ttsRequestAt === undefined) turn.times.ttsRequestAt = this.now();
        const audio = firstItemTimeout(this.deps.tts.synthesize(speakable, ctl.signal), c.ttsTimeoutMs, 'tts', () => ctl.abort());
        for await (const chunk of audio) {
          if (turn.signal.aborted) return;
          this.emitAudio(turn, chunk);
          timing.endMs = turn.audioMs;
        }
      } catch (err) {
        if (turn.signal.aborted) return;
        turn.ttsFailed = true; // remaining sentences become captions only
        this.recordError('tts', err);
        this.send({ type: 'error', code: 'tts_failed', message: 'Speech synthesis failed; showing text only.' });
      }
    }
  }

  private emitAudio(turn: Turn, chunk: Buffer): void {
    const t = this.now();
    if (!turn.hadAudio) {
      turn.hadAudio = true;
      turn.times.firstAudioAt = t;
      if (this.state === 'THINKING') this.fire('REPLY_READY'); // -> SPEAKING (before the first audio frame)
      this.upsertMetrics(turn, true);
    }
    if (!turn.roundFirstAudio.has(turn.currentRound)) turn.roundFirstAudio.set(turn.currentRound, t);
    const ms = chunk.length / BYTES_PER_MS;
    turn.audioMs += ms;
    turn.playEndAt = Math.max(turn.playEndAt, t) + ms; // models the client's playback queue
    this.transport?.sendAudio(turn.turnSeq, chunk);
  }

  /** All text is queued: wait for TTS to drain, then return to LISTENING when playback should be over. */
  private async finishSpeech(turn: Turn): Promise<void> {
    turn.queue?.close();
    await turn.consumer;
    if (turn.signal.aborted) return;
    const wait = turn.hadAudio ? Math.max(0, turn.playEndAt - this.now()) + this.deps.config.playbackMarginMs : 0;
    turn.finishTimer = setTimeout(() => this.completeTurn(turn), wait);
  }

  private completeTurn(turn: Turn): void {
    if (this.turn !== turn || turn.signal.aborted) return;
    if (turn.finalText) this.history.push({ role: 'assistant', content: turn.finalText });
    this.recordAgentTurn(turn, turn.sentences.map((s) => s.text).join(' '), false);
    this.deps.memory?.remember({ user: turn.userText, assistant: turn.finalText ?? '' });
    this.upsertMetrics(turn, true);
    this.turn = null;
    this.lastActivityAt = this.now();
    this.fire('REPLY_FINISHED');
    void this.persist();
  }

  // ------------------------------------------------------------------ barge-in

  /**
   * Stop everything for the current turn. History keeps only what the user actually heard:
   * sentences whose audio had started playing at `playedMs` (from the client, else estimated).
   */
  private cancelTurn(source: 'client' | 'server_vad' | 'end', clientPlayedMs?: number): void {
    const turn = this.turn;
    if (!turn || (this.state !== 'SPEAKING' && this.state !== 'THINKING')) return;
    const t0 = this.now();

    turn.abort.abort();
    clearTimeout(turn.finishTimer);
    turn.queue?.close();
    if (turn.utt) {
      turn.utt.cancelled = true;
      turn.utt.stt.close();
    }

    const playedMs =
      clientPlayedMs ?? (turn.hadAudio ? Math.min(turn.audioMs, Math.max(0, t0 - (turn.times.firstAudioAt ?? t0))) : 0);
    const spoken = turn.sentences.filter((s) => s.endMs > s.startMs && s.startMs < playedMs - 30);

    if (turn.userRecorded) {
      const lastRoundText = spoken
        .filter((s) => s.round === turn.round)
        .map((s) => s.text)
        .join(' ')
        .trim();
      if (lastRoundText) this.history.push({ role: 'assistant', content: lastRoundText });
      this.recordAgentTurn(turn, spoken.map((s) => s.text).join(' '), true);
      this.deps.memory?.remember({ user: turn.userText, assistant: spoken.map((s) => s.text).join(' ') });
      this.upsertMetrics(turn, false);
    }

    this.turn = null;
    this.log.info(`barge-in (${source}) after ${Math.round(playedMs)} ms of audio`);
    if (source !== 'end') {
      this.fire('BARGE_IN'); // -> LISTENING
      void this.persist();
    }
  }

  // ------------------------------------------------------------------ errors

  private async stageError(turn: Turn, stage: string, err: unknown): Promise<void> {
    if (turn.signal.aborted) return;
    this.recordError(stage, err);
    this.send({ type: 'error', code: `${stage}_failed`, message: `The ${stage.toUpperCase()} step failed; the call continues.` });
    // Say the fallback line (through TTS if it still works) and carry on listening.
    this.say(turn, this.deps.config.fallbackLine, turn.round);
    turn.finalText = undefined;
    await this.finishSpeech(turn);
  }

  private recordError(stage: string, err: unknown, codeOverride?: string): void {
    const message = err instanceof Error ? err.message : String(err);
    const code = codeOverride ?? (err instanceof TimeoutError ? `${stage}_timeout` : `${stage}_error`);
    this.record.errors.push({ stage, code, message, timestamp: new Date().toISOString() });
    this.log.warn(`${stage} error: ${message}`);
  }

  // ------------------------------------------------------------------ ending

  /** Timeout / max-duration path: say a short goodbye, then end. */
  private async endWithGoodbye(reason: EndReason): Promise<void> {
    if (this.ending || this.state === 'ENDED') return;
    this.ending = true;
    const c = this.deps.config;
    this.cancelTurn('end');
    if (this.state === 'SPEAKING' || this.state === 'THINKING') this.fire('BARGE_IN'); // back to LISTENING
    if (this.utt) {
      this.utt.cancelled = true;
      this.utt.stt.close();
      this.utt = null;
    }

    const turn = new Turn(this.now());
    this.turn = turn;
    this.fire('GOODBYE'); // LISTENING -> SPEAKING
    try {
      await Promise.race([
        (async () => {
          this.say(turn, c.goodbyeLine, 0);
          turn.queue!.close();
          await turn.consumer;
          await sleep(Math.max(0, turn.playEndAt - this.now()) + 200);
        })(),
        sleep(c.goodbyeMaxMs),
      ]);
    } catch (err) {
      this.recordError('tts', err);
    }
    this.recordAgentTurn(turn, c.goodbyeLine, false);
    await this.finalize(reason);
  }

  private async finalize(reason: EndReason): Promise<void> {
    if (this.state === 'ENDED') return;
    this.ending = true;
    for (const t of this.timers) {
      clearTimeout(t);
      clearInterval(t);
    }
    this.timers = [];
    this.cancelTurn('end'); // records whatever was already spoken
    if (this.turn) {
      this.turn.abort.abort();
      clearTimeout(this.turn.finishTimer);
      this.turn.queue?.close();
      this.turn = null;
    }
    if (this.utt) {
      this.utt.cancelled = true;
      this.utt.stt.close();
      this.utt = null;
    }

    this.fire('END');
    this.unsubMemory?.();
    this.unsubMemory = null;
    this.record.ended_at = new Date().toISOString();
    this.record.end_reason = reason;
    this.send({ type: 'call_ended', reason });
    await this.persist();
    this.transport?.close();
    this.transport = null;
    this.deps.onEnded?.(this);
  }

  // ------------------------------------------------------------------ helpers

  private fire(event: SessionEvent): boolean {
    const next = transition(this.state, event);
    if (!next) {
      this.log.warn(`ignored illegal transition ${this.state} + ${event}`);
      return false;
    }
    if (next !== this.state) {
      this.state = next;
      this.send({ type: 'state', state: next.toLowerCase() });
    }
    return true;
  }

  private send(msg: Record<string, unknown>): void {
    try {
      this.transport?.sendJson(msg);
    } catch (err) {
      this.log.debug('send failed', err);
    }
  }

  private ensureTurnId(turn: Turn): void {
    if (!turn.turnId) {
      turn.turnSeq = ++this.turnCounter;
      turn.turnId = `t${turn.turnSeq}`;
    }
  }

  private recordAgentTurn(turn: Turn, text: string, interrupted: boolean): void {
    if (!turn.turnId) return;
    this.record.turns.push({ turn_id: turn.turnId, role: 'agent', text, interrupted, tool_calls: turn.toolCalls });
  }

  private upsertMetrics(turn: Turn, publish: boolean): void {
    if (!turn.turnId || !turn.userRecorded) return;
    const t = turn.times;
    const r = (v: number): number => Math.round(v);
    const firstFinalAnswerAudio = turn.roundFirstAudio.get(turn.finalRound);
    const m: TurnMetrics = {
      turn_id: turn.turnId,
      vad_end_ms: r(t.vadEndAt - t.lastSpeechAt),
      stt_final_ms: t.sttFinalAt !== undefined ? r(t.sttFinalAt - t.vadEndAt) : null,
      llm_first_token_ms:
        t.llmFirstTokenAt !== undefined && t.sttFinalAt !== undefined ? r(t.llmFirstTokenAt - t.sttFinalAt) : null,
      tts_first_audio_ms:
        t.firstAudioAt !== undefined && t.ttsRequestAt !== undefined ? r(t.firstAudioAt - t.ttsRequestAt) : null,
      total_ms: t.firstAudioAt !== undefined ? r(t.firstAudioAt - t.lastSpeechAt) : null,
      answer_ms: firstFinalAnswerAudio !== undefined ? r(firstFinalAnswerAudio - t.lastSpeechAt) : null,
      had_tool: turn.hadTool,
      tool_ms: r(t.toolMs),
    };
    const i = this.record.metrics.findIndex((x) => x.turn_id === m.turn_id);
    if (i >= 0) this.record.metrics[i] = m;
    else this.record.metrics.push(m);
    if (publish) this.send({ type: 'turn_metrics', ...m });
  }

  /** Saves are chained so an older snapshot can never overwrite a newer one. */
  private persist(): Promise<void> {
    const snap = this.snapshot();
    this.persistChain = this.persistChain
      .then(() => this.deps.store.save(snap))
      .catch((err) => this.log.error('persist failed', err));
    return this.persistChain;
  }
}
