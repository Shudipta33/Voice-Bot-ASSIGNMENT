import { describe, expect, it } from 'vitest';
import { MockLlm, defaultResponder } from '../src/providers/llm/mock';
import { MockStt } from '../src/providers/stt/mock';
import { MockTts } from '../src/providers/tts/mock';
import { brokenTool, feed, lowNoise, makeSession, say, sleep, waitFor } from './helpers';
import { synthSpeechLike } from '../src/util/pcm';
import type { TtsAdapter } from '../src/types';

const listeningCount = (t: { states(): string[] }) => t.states().filter((s) => s === 'listening').length;

describe('happy path: tool call + multi-turn history + metrics', () => {
  it('runs a turn end to end and carries history to the next one', async () => {
    const { session, transport, llm } = makeSession({
      stt: new MockStt({ finalizeDelayMs: 10, lines: ['What time is it?', 'Remember that my name is Alex.'] }),
    });

    say(session);
    await waitFor(() => listeningCount(transport) === 2, 5000, 'turn 1 to finish');

    // Event order is what the client relies on.
    const types = transport.json.map((m) => (m.type === 'state' ? `state:${m.state}` : m.type));
    const idx = (x: string) => types.indexOf(x);
    expect(idx('state:thinking')).toBeLessThan(idx('transcript_final'));
    expect(idx('transcript_final')).toBeLessThan(idx('agent_text'));
    expect(idx('state:speaking')).toBeLessThan(types.lastIndexOf('state:listening'));
    expect(transport.of('transcript_final')[0]).toMatchObject({ text: 'What time is it?', turn_id: 't1' });
    expect(transport.audio.length).toBeGreaterThan(0);
    expect(new Set(transport.audio.map((a) => a.seq))).toEqual(new Set([1]));

    const spoken = transport.of('agent_text').map((m) => m.text).join(' ');
    expect(spoken).toContain('Let me check that.'); // filler spoken while the tool runs
    expect(spoken).toMatch(/It is /);

    say(session);
    await waitFor(() => listeningCount(transport) === 3, 5000, 'turn 2 to finish');
    expect(JSON.stringify(llm.calls[2])).toContain('What time is it?'); // history carried over

    // Persisted per-turn data.
    const rec = session.snapshot();
    expect(rec.turns.map((t) => `${t.turn_id}:${t.role}`)).toEqual(['t1:user', 't1:agent', 't2:user', 't2:agent']);
    expect(rec.turns[1].tool_calls[0]).toMatchObject({ name: 'get_current_time' });
    const m = rec.metrics[0];
    expect(m.had_tool).toBe(true);
    for (const k of ['vad_end_ms', 'stt_final_ms', 'llm_first_token_ms', 'tts_first_audio_ms', 'total_ms', 'answer_ms'] as const) {
      expect(typeof m[k]).toBe('number');
    }
    expect(m.answer_ms!).toBeGreaterThanOrEqual(m.total_ms!); // the filler is first; the real answer comes after the tool
  });
});

describe('noise and empty utterances', () => {
  it('ignores low-level noise: no STT, no LLM, no state change', async () => {
    const { session, transport, llm } = makeSession();
    feed(session, lowNoise(2500));
    await sleep(50);
    expect(llm.calls.length).toBe(0);
    expect(transport.states()).toEqual(['listening']);
  });

  it('drops an utterance whose transcript is empty without calling the LLM', async () => {
    const { session, transport, llm } = makeSession({ stt: new MockStt({ finalizeDelayMs: 5, transcriber: () => '' }) });
    say(session);
    await waitFor(() => listeningCount(transport) === 2, 3000, 'return to listening');
    expect(llm.calls.length).toBe(0);
    expect(transport.of('transcript_final')).toEqual([]);
    expect(transport.of('error')).toEqual([]);
    expect(session.state).toBe('LISTENING');
  });
});

describe('barge-in', () => {
  const longReply = () =>
    new MockLlm({
      firstTokenDelayMs: 5,
      tokenDelayMs: 1,
      responder: () => [{ type: 'text', delta: 'First sentence here. Second sentence here. Third sentence here. ' }],
    });

  it('client interrupt stops TTS immediately and keeps only what was actually played', async () => {
    const llm = longReply();
    const tts = new MockTts({ firstChunkDelayMs: 5, chunkDelayMs: 20, msPerChar: 60 }); // real-time speed
    const { session, transport } = makeSession({
      llm,
      tts,
      stt: new MockStt({ finalizeDelayMs: 5, lines: ['tell me everything', 'ok next question'] }),
    });

    say(session);
    await waitFor(() => transport.states().includes('speaking'), 3000, 'speaking');
    await sleep(150);
    const turnId = transport.of('transcript_final')[0].turn_id;
    session.onClientEvent({ type: 'interrupt', turn_id: turnId, played_ms: 700 });

    expect(session.state).toBe('LISTENING');
    expect(transport.states().slice(-1)[0]).toBe('listening');
    const framesAtInterrupt = transport.audio.length;
    await sleep(250);
    expect(transport.audio.length).toBe(framesAtInterrupt); // no audio after the interrupt

    const rec = session.snapshot();
    const agent = rec.turns.find((t) => t.role === 'agent')!;
    expect(agent.interrupted).toBe(true);
    expect(agent.text).toContain('First sentence here.');
    expect(agent.text).not.toContain('Third');

    // The next LLM call sees only the spoken part.
    say(session);
    await waitFor(() => llm.calls.length >= 2, 3000, 'second llm call');
    const sent = JSON.stringify(llm.calls[1]);
    expect(sent).toContain('First sentence here.');
    expect(sent).not.toContain('Third sentence');
  });

  it('ignores a stale interrupt for a turn that is no longer current', async () => {
    const { session, transport } = makeSession({
      llm: longReply(),
      tts: new MockTts({ firstChunkDelayMs: 5, chunkDelayMs: 20, msPerChar: 60 }),
    });
    say(session);
    await waitFor(() => transport.states().includes('speaking'), 3000, 'speaking');
    session.onClientEvent({ type: 'interrupt', turn_id: 't99' });
    expect(session.state).toBe('SPEAKING');
  });

  it('server-side VAD also detects the user talking over the agent, and the new utterance is transcribed', async () => {
    const { session, transport, llm } = makeSession({
      llm: longReply(),
      tts: new MockTts({ firstChunkDelayMs: 5, chunkDelayMs: 20, msPerChar: 60 }),
      stt: new MockStt({ finalizeDelayMs: 5, lines: ['first question', 'second question'] }),
    });
    say(session);
    await waitFor(() => transport.states().includes('speaking'), 3000, 'speaking');

    feed(session, synthSpeechLike(700)); // user talks over the agent
    expect(session.state).toBe('LISTENING');
    feed(session, Buffer.alloc(32 * 600)); // ...then stops
    await waitFor(() => transport.of('transcript_final').length === 2, 3000, 'second transcript');
    expect(transport.of('transcript_final')[1].text).toBe('second question');
    expect(llm.calls.length).toBeGreaterThanOrEqual(2);
    expect(session.snapshot().turns.find((t) => t.role === 'agent')!.interrupted).toBe(true);
  });
});

describe('error handling (spec section 6)', () => {
  it('STT error: speaks the fallback line, logs the error, and the call continues', async () => {
    const tts = new MockTts({ firstChunkDelayMs: 5, chunkDelayMs: 1, msPerChar: 1 });
    const { session, transport, llm } = makeSession({ stt: new MockStt({ failWith: new Error('stt down') }), tts });
    say(session);
    await waitFor(() => listeningCount(transport) === 2, 4000, 'recover to listening');
    expect(transport.of('error')[0]).toMatchObject({ code: 'stt_failed' });
    expect(transport.of('agent_text')[0].text).toMatch(/didn't catch that/);
    expect(tts.requests[0]).toMatch(/didn't catch that/); // really spoken
    expect(llm.calls.length).toBe(0);
    expect(session.snapshot().errors[0]).toMatchObject({ stage: 'stt', code: 'stt_error' });
    expect(session.state).toBe('LISTENING');
  });

  it('LLM error: speaks the fallback line and continues', async () => {
    const tts = new MockTts({ firstChunkDelayMs: 5, chunkDelayMs: 1, msPerChar: 1 });
    const { session, transport } = makeSession({ llm: new MockLlm({ failWith: new Error('llm 500') }), tts });
    say(session);
    await waitFor(() => listeningCount(transport) === 2, 4000, 'recover to listening');
    expect(transport.of('error')[0]).toMatchObject({ code: 'llm_failed' });
    expect(tts.requests.some((r) => /didn't catch that/.test(r))).toBe(true);
    expect(session.snapshot().errors[0].stage).toBe('llm');
  });

  it('LLM timeout (no first token in time) is handled like an error', async () => {
    const hang = new MockLlm({ firstTokenDelayMs: 10_000 });
    const { session, transport } = makeSession({ llm: hang, env: { LLM_TIMEOUT_MS: '150' } });
    say(session);
    await waitFor(() => transport.of('error').length > 0, 3000, 'timeout error');
    expect(transport.of('error')[0].code).toBe('llm_failed');
    expect(session.snapshot().errors[0].code).toBe('llm_timeout');
    await waitFor(() => listeningCount(transport) === 2, 4000, 'recover');
  });

  it('TTS error: caption is still shown, error logged, no audio, call continues', async () => {
    const { session, transport } = makeSession({ tts: new MockTts({ failWith: new Error('tts down') }) });
    say(session);
    await waitFor(() => listeningCount(transport) === 2, 4000, 'recover to listening');
    expect(transport.of('error').some((e) => e.code === 'tts_failed')).toBe(true);
    expect(transport.of('agent_text').length).toBeGreaterThan(0);
    expect(transport.audio.length).toBe(0);
    expect(session.snapshot().errors.some((e) => e.stage === 'tts')).toBe(true);
  });

  it('tool failure: the LLM receives the error and answers gracefully', async () => {
    const { session, transport, llm } = makeSession({
      stt: new MockStt({ finalizeDelayMs: 5, lines: ['Look up my record.'] }),
      tools: [brokenTool],
      llm: new MockLlm({
        firstTokenDelayMs: 5,
        tokenDelayMs: 1,
        responder: (messages, system) => {
          const last = messages[messages.length - 1];
          if (typeof last.content === 'string') return [{ type: 'tool_use', id: 'r1', name: 'lookup_record', input: {} }];
          return defaultResponder(messages, system);
        },
      }),
    });
    say(session);
    await waitFor(() => listeningCount(transport) === 2, 5000, 'finish');
    const secondCall = JSON.stringify(llm.calls[1]);
    expect(secondCall).toContain('"is_error":true');
    expect(secondCall).toContain('record system unavailable');
    expect(transport.of('agent_text').map((m) => m.text).join(' ')).toMatch(/tool is not working/);
    const rec = session.snapshot();
    expect(rec.turns.find((t) => t.role === 'agent')!.tool_calls[0].error).toMatch(/unavailable/);
    expect(rec.errors.some((e) => e.code === 'tool_failed')).toBe(true);
    expect(session.state).toBe('LISTENING'); // call continues
  });
});

describe('call end conditions', () => {
  it('max duration: says goodbye, sends call_ended, persists', async () => {
    const { session, transport, store } = makeSession({ env: { MAX_CALL_MS: '250', SILENCE_TIMEOUT_MS: '60000' } });
    await waitFor(() => transport.of('call_ended').length === 1, 4000, 'call_ended');
    expect(transport.of('call_ended')[0].reason).toBe('max_duration');
    expect(transport.of('agent_text')[0].text).toMatch(/Goodbye/);
    expect(transport.audio.length).toBeGreaterThan(0); // goodbye was spoken, not just captioned
    expect(transport.closed).toBe(true);
    expect(session.state).toBe('ENDED');
    const saved = store.data.get(session.id)!;
    expect(saved.end_reason).toBe('max_duration');
    expect(saved.ended_at).not.toBeNull();
  });

  it('silence timeout: says goodbye then ends', async () => {
    const { session, transport } = makeSession({ env: { SILENCE_TIMEOUT_MS: '200', MAX_CALL_MS: '60000' } });
    await waitFor(() => transport.of('call_ended').length === 1, 4000, 'call_ended');
    expect(transport.of('call_ended')[0].reason).toBe('silence_timeout');
    expect(transport.of('agent_text')[0].text).toMatch(/Goodbye/);
    expect(session.state).toBe('ENDED');
  });

  it('End Call from the client: ends immediately with user_ended', async () => {
    const { session, transport } = makeSession();
    session.onClientEvent({ type: 'end_call' });
    await waitFor(() => session.state === 'ENDED', 2000, 'ended');
    expect(transport.of('call_ended')[0].reason).toBe('user_ended');
  });

  it('WebSocket drop: session ends as ws_closed and the transcript is kept', async () => {
    const { session, transport, store } = makeSession({
      stt: new MockStt({ finalizeDelayMs: 5, lines: ['What time is it?'] }),
    });
    say(session);
    await waitFor(() => listeningCount(transport) === 2, 5000, 'turn');
    session.onSocketClosed();
    await waitFor(() => store.data.get(session.id)?.end_reason === 'ws_closed', 2000, 'persist');
    const saved = store.data.get(session.id)!;
    expect(saved.turns.length).toBe(2);
    expect(saved.metrics.length).toBe(1);
    expect(session.state).toBe('ENDED');
  });

  it('a drop in the middle of speaking still saves what was spoken', async () => {
    const { session, transport, store } = makeSession({
      llm: new MockLlm({ firstTokenDelayMs: 5, tokenDelayMs: 1, responder: () => [{ type: 'text', delta: 'One long sentence goes here. And another one follows it. ' }] }),
      tts: new MockTts({ firstChunkDelayMs: 5, chunkDelayMs: 20, msPerChar: 60 }),
    });
    say(session);
    await waitFor(() => transport.states().includes('speaking'), 3000, 'speaking');
    await sleep(100);
    session.onSocketClosed();
    await waitFor(() => store.data.get(session.id)?.end_reason === 'ws_closed', 2000, 'persist');
    expect(store.data.get(session.id)!.turns.some((t) => t.role === 'agent' && t.interrupted)).toBe(true);
  });
});

describe('provider swap', () => {
  it('a brand-new TTS adapter works with zero pipeline changes', async () => {
    class BeepTts implements TtsAdapter {
      readonly name = 'beep';
      readonly seen: string[] = [];
      async *synthesize(text: string): AsyncGenerator<Buffer> {
        this.seen.push(text);
        yield Buffer.alloc(640);
        yield Buffer.alloc(640);
      }
    }
    const tts = new BeepTts();
    const { session, transport } = makeSession({ tts });
    say(session);
    await waitFor(() => listeningCount(transport) === 2, 4000, 'turn');
    expect(tts.seen.length).toBeGreaterThan(0);
    expect(transport.audio.length).toBeGreaterThan(0);
    expect(session.snapshot().config).toMatchObject({ providers: { tts: 'beep' } });
  });
});
