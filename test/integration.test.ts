import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { loadConfig, ROOT } from '../src/config';
import { createApp } from '../src/server';
import { FileStore } from '../src/store/fileStore';
import { MockStt } from '../src/providers/stt/mock';
import { MockLlm } from '../src/providers/llm/mock';
import { MockTts } from '../src/providers/tts/mock';
import { frames, parseWav16kMono } from '../src/util/pcm';
import { sleep, waitFor } from './helpers';

/**
 * Full pipeline over a real HTTP server and a real WebSocket, driven by a WAV file streamed in real time
 * exactly like the browser would. STT/LLM/TTS are mocks (no keys, deterministic), everything else is real:
 * framing, the VAD, utterance detection, the state machine, tool calling, persistence, GET /sessions/:id.
 *
 * Caveat, stated plainly: the WAV is synthetic (a speech-like tone), not a human recording.
 */
describe('integration: recorded audio file through the full pipeline', () => {
  let tmp: string;
  let app: ReturnType<typeof createApp>;
  let base: string;
  let port: number;

  beforeAll(async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'voice-agent-it-'));
    const config = loadConfig({ DATA_DIR: tmp, VAD_SILENCE_MS: '500', PLAYBACK_MARGIN_MS: '50', LOG_LEVEL: 'error' });
    app = createApp({
      config,
      store: new FileStore(tmp),
      memoryPath: path.join(tmp, 'memory.json'),
      providers: {
        stt: new MockStt({ lines: ['What time is it in Patiala?'], finalizeDelayMs: 20 }),
        llm: new MockLlm({ firstTokenDelayMs: 20, tokenDelayMs: 2 }),
        tts: new MockTts({ firstChunkDelayMs: 20, chunkDelayMs: 2, msPerChar: 2 }),
      },
    });
    port = await app.listen(0);
    base = `http://127.0.0.1:${port}`;
  });

  afterAll(async () => {
    await app.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('POST /sessions -> stream WAV over WS -> captions, state changes, tool call, audio back -> GET /sessions/:id', async () => {
    const created = await fetch(`${base}/sessions`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    expect(created.status).toBe(201);
    const { session_id } = (await created.json()) as { session_id: string };

    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/voice?session_id=${session_id}`);
    const events: any[] = [];
    const audio: Buffer[] = [];
    ws.on('message', (data, isBinary) => {
      if (isBinary) audio.push(data as Buffer);
      else events.push(JSON.parse(data.toString()));
    });
    const closed = new Promise<void>((resolve) => ws.once('close', () => resolve())); // registered early: the server closes right after call_ended
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve());
      ws.once('error', reject);
    });

    // Stream the file at real-time pace, 20 ms frames.
    const pcm = parseWav16kMono(fs.readFileSync(path.join(ROOT, 'test/fixtures/utterance.wav')));
    const t0 = Date.now();
    let n = 0;
    for (const f of frames(pcm)) {
      ws.send(f);
      n++;
      const wait = t0 + n * 20 - Date.now();
      if (wait > 0) await sleep(wait);
    }

    await waitFor(() => events.filter((e) => e.type === 'state' && e.state === 'listening').length >= 2, 12_000, 'reply to finish');

    const types = events.map((e) => (e.type === 'state' ? `state:${e.state}` : e.type));
    expect(types[0]).toBe('state:listening');
    expect(types).toContain('transcript_partial'); // live captions
    expect(types).toContain('transcript_final');
    expect(types.indexOf('state:thinking')).toBeLessThan(types.indexOf('state:speaking'));
    expect(events.find((e) => e.type === 'transcript_final')).toMatchObject({ text: 'What time is it in Patiala?', turn_id: 't1' });
    expect(events.filter((e) => e.type === 'agent_text').map((e) => e.text).join(' ')).toMatch(/It is /);
    // The UI sees the tool call start and finish.
    const toolEvents = events.filter((e) => e.type === 'tool_call');
    expect(toolEvents.map((e) => e.state)).toEqual(['running', 'done']);
    expect(toolEvents[1]).toMatchObject({ name: 'get_current_time', turn_id: 't1' });

    // Memory: the current memory is sent on connect, then updated in the background after the turn.
    expect(events.find((e) => e.type === 'memory')).toMatchObject({ status: 'ready' });
    await waitFor(() => events.some((e) => e.type === 'memory' && e.status === 'ready' && e.memory.exchanges === 1), 4000, 'memory update');
    expect(events.filter((e) => e.type === 'memory').at(-1).memory.keywords).toContain('patiala');

    // Agent audio arrives as [uint32 turn_seq][PCM16].
    expect(audio.length).toBeGreaterThan(0);
    expect(audio[0].readUInt32BE(0)).toBe(1);
    expect((audio[0].length - 4) % 2).toBe(0);

    ws.send(JSON.stringify({ type: 'end_call' }));
    await waitFor(() => events.some((e) => e.type === 'call_ended'), 3000, 'call_ended');
    expect(events.find((e) => e.type === 'call_ended').reason).toBe('user_ended');
    await closed;

    // Retrievable by session_id, with per-stage latencies.
    const res = await fetch(`${base}/sessions/${session_id}`);
    expect(res.status).toBe(200);
    const body: any = await res.json();
    expect(body.end_reason).toBe('user_ended');
    expect(body.transcript.map((t: any) => t.role)).toEqual(['user', 'agent']);
    expect(body.transcript[1].tool_calls[0].name).toBe('get_current_time');
    const m = body.metrics[0];
    for (const k of ['vad_end_ms', 'stt_final_ms', 'llm_first_token_ms', 'tts_first_audio_ms', 'total_ms']) {
      expect(typeof m[k]).toBe('number');
    }
    // VAD end is measured from the last speech frame, so it should be close to the 500 ms silence setting.
    expect(m.vad_end_ms).toBeGreaterThanOrEqual(450);
    expect(m.vad_end_ms).toBeLessThan(900);
    expect(body.config.providers).toEqual({ stt: 'mock', llm: 'mock', tts: 'mock' });

    // And it really is on disk, so it survives a restart. Memory too.
    expect(fs.existsSync(path.join(tmp, 'sessions', `${session_id}.json`))).toBe(true);
    expect(JSON.parse(fs.readFileSync(path.join(tmp, 'memory.json'), 'utf8')).keywords).toContain('patiala');
  }, 25_000);

  it('rejects a WebSocket for an unknown session', async () => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/voice?session_id=does-not-exist`);
    const code = await new Promise<number>((resolve) => ws.once('close', (c) => resolve(c)));
    expect(code).toBe(4404);
  });

  it('GET /sessions/:id returns 404 for unknown ids and /health responds', async () => {
    expect((await fetch(`${base}/sessions/nope`)).status).toBe(404);
    expect(((await (await fetch(`${base}/health`)).json()) as any).ok).toBe(true);
  });

  it('GET /memory returns what is remembered and DELETE /memory clears it', async () => {
    const before: any = await (await fetch(`${base}/memory`)).json();
    expect(before).toHaveProperty('summary');
    expect(Array.isArray(before.keywords)).toBe(true);
    const cleared: any = await (await fetch(`${base}/memory`, { method: 'DELETE' })).json();
    expect(cleared).toMatchObject({ summary: '', keywords: [], facts: [], exchanges: 0 });
    expect(((await (await fetch(`${base}/memory`)).json()) as any).facts).toEqual([]);
  });

  it('a dropped socket ends the session and the transcript stays retrievable', async () => {
    const { session_id } = (await (await fetch(`${base}/sessions`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).json()) as any;
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/voice?session_id=${session_id}`);
    await new Promise((r) => ws.once('open', r));
    ws.terminate(); // abrupt drop, no end_call
    await waitFor(() => fs.existsSync(path.join(tmp, 'sessions', `${session_id}.json`)) && JSON.parse(fs.readFileSync(path.join(tmp, 'sessions', `${session_id}.json`), 'utf8')).end_reason === 'ws_closed', 4000, 'ws_closed persisted');
    const body: any = await (await fetch(`${base}/sessions/${session_id}`)).json();
    expect(body.end_reason).toBe('ws_closed');
  });
});
