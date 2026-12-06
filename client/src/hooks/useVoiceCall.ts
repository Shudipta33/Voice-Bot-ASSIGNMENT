// The call engine: mic capture -> WebSocket -> playback, captions, metrics, tool calls, barge-in.
// Same wire protocol as the plain client in web/app.js (see the README):
//   client -> server : binary frames of 320 PCM16 samples (20 ms at 16 kHz), JSON {interrupt|end_call}
//   server -> client : binary [uint32 BE turn_seq][PCM16 LE], JSON events
// Heavy per-frame data (levels) lives in refs; React state only changes on real events.

import { useCallback, useEffect, useRef, useState } from 'react';

export type CallState = 'idle' | 'connecting' | 'listening' | 'thinking' | 'speaking' | 'ended' | 'error';

export interface CaptionLine {
  id: string;
  role: 'user' | 'agent';
  text: string;
  partial?: boolean;
  interrupted?: boolean;
}

export interface TurnMetrics {
  turn_id: string;
  vad_end_ms?: number | null;
  stt_final_ms?: number | null;
  llm_first_token_ms?: number | null;
  tts_first_audio_ms?: number | null;
  total_ms?: number | null;
  answer_ms?: number | null;
  tool_ms?: number | null;
  had_tool?: boolean;
  interrupted?: boolean;
}

export interface ToolCallEvent {
  id: string;
  turn_id: string;
  name: string;
  input: Record<string, unknown>;
  state: 'running' | 'done' | 'error';
  result?: Record<string, unknown>;
  error?: string;
  ms?: number;
}

export interface MemoryState {
  summary: string;
  keywords: string[];
  facts: string[];
  updated_at: string | null;
  exchanges: number;
}
export type MemoryStatus = 'ready' | 'updating' | 'failed';

export interface ServerConfig {
  providers: { stt: string; llm: string; tts: string };
  mock: boolean;
  sample_rate: number;
  vad_silence_ms: number;
  setup_required?: boolean;
  setup_message?: string | null;
}

const END_LABELS: Record<string, string> = {
  user_ended: 'Call ended',
  silence_timeout: 'Call ended after silence',
  max_duration: 'Call ended at the time limit',
  ws_closed: 'Disconnected',
};

/** Frames of sustained level needed before the client cuts the agent off (5 x 20 ms = 100 ms). */
const BARGE_FRAMES = 5;

function rmsOfPcm16(buf: ArrayBuffer): number {
  const s = new Int16Array(buf);
  if (s.length === 0) return 0;
  let sum = 0;
  for (let i = 0; i < s.length; i += 4) {
    const v = s[i] / 32768;
    sum += v * v;
  }
  return Math.sqrt(sum / Math.ceil(s.length / 4));
}

export function useVoiceCall(bargeThreshold: number) {
  const [state, setState] = useState<CallState>('idle');
  const [statusText, setStatusText] = useState('Ready');
  const [lines, setLines] = useState<CaptionLine[]>([]);
  const [metrics, setMetrics] = useState<TurnMetrics[]>([]);
  const [tools, setTools] = useState<ToolCallEvent[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [sessionId, setSessionId] = useState<string | null>(null);
  const [config, setConfig] = useState<ServerConfig | null>(null);
  const [level, setLevel] = useState(0);
  const [memory, setMemory] = useState<MemoryState | null>(null);
  const [memoryStatus, setMemoryStatus] = useState<MemoryStatus>('ready');

  const r = useRef({
    ws: null as WebSocket | null,
    ctx: null as AudioContext | null,
    mic: null as MediaStream | null,
    play: null as AudioWorkletNode | null,
    ended: true,
    state: 'idle' as CallState,
    turnId: null as string | null,
    turnSeq: 0,
    minAcceptTurn: 0,
    playedMs: 0,
    interrupted: false,
    bargeFrames: 0,
    micLevel: 0,
    agentLevel: 0,
    threshold: bargeThreshold,
  });
  r.current.threshold = bargeThreshold;

  // Load provider info once so the page can show which stack is live (and warn in mock mode).
  // What the assistant remembers is shown even before a call starts (it persists across calls).
  const loadMemory = useCallback(() => {
    fetch('/memory')
      .then((res) => res.json())
      .then((m) => {
        setMemory(m);
        setMemoryStatus(m.status ?? 'ready');
      })
      .catch(() => undefined);
  }, []);
  useEffect(loadMemory, [loadMemory]);

  const clearMemory = useCallback(async () => {
    const res = await fetch('/memory', { method: 'DELETE' });
    setMemory(await res.json());
    setMemoryStatus('ready');
  }, []);

  useEffect(() => {
    fetch('/config')
      .then((res) => res.json())
      .then(setConfig)
      .catch(() => setConfig(null));
  }, []);

  // One timer publishes the visual level ~30 times a second instead of on every 20 ms frame.
  useEffect(() => {
    const id = setInterval(() => {
      const s = r.current;
      const raw = s.state === 'speaking' ? s.agentLevel : s.micLevel;
      // Speech RMS sits around 0.01-0.2; a square-root curve spreads it over 0..1 for the bars.
      setLevel(Math.min(1, Math.sqrt(raw) * 2.2));
      s.agentLevel *= 0.85;
    }, 33);
    return () => clearInterval(id);
  }, []);

  const setCallState = useCallback((s: CallState, text?: string) => {
    r.current.state = s;
    setState(s);
    const defaults: Record<CallState, string> = {
      idle: 'Ready',
      connecting: 'Connecting',
      listening: 'Listening',
      thinking: 'Thinking',
      speaking: 'Speaking',
      ended: 'Call ended',
      error: 'Something went wrong',
    };
    setStatusText(text ?? defaults[s]);
  }, []);

  const cleanup = useCallback(() => {
    const s = r.current;
    try {
      s.mic?.getTracks().forEach((t) => t.stop());
    } catch {
      /* ignore */
    }
    try {
      void s.ctx?.close();
    } catch {
      /* ignore */
    }
    try {
      if (s.ws && s.ws.readyState <= 1) s.ws.close();
    } catch {
      /* ignore */
    }
    s.mic = null;
    s.ctx = null;
    s.play = null;
    s.ws = null;
    s.micLevel = 0;
    s.agentLevel = 0;
  }, []);

  const finishCall = useCallback(
    (reason: string) => {
      r.current.ended = true;
      setCallState('ended', END_LABELS[reason] ?? 'Call ended');
      cleanup();
    },
    [cleanup, setCallState],
  );

  const doInterrupt = useCallback(() => {
    const s = r.current;
    s.interrupted = true;
    s.bargeFrames = 0;
    s.play?.port.postMessage({ type: 'flush' });
    s.minAcceptTurn = s.turnSeq + 1; // drop in-flight audio from the turn we just cut off
    if (s.ws?.readyState === WebSocket.OPEN) {
      s.ws.send(JSON.stringify({ type: 'interrupt', turn_id: s.turnId, played_ms: Math.round(s.playedMs) }));
    }
    const cut = s.turnId;
    setLines((ls) => ls.map((l) => (l.role === 'agent' && l.id === `a-${cut}` ? { ...l, interrupted: true } : l)));
  }, []);

  const onMessage = useCallback(
    (ev: MessageEvent) => {
      const s = r.current;
      if (typeof ev.data !== 'string') {
        const buf = ev.data as ArrayBuffer;
        if (buf.byteLength <= 4 || !s.play) return;
        const seq = new DataView(buf).getUint32(0);
        if (seq < s.minAcceptTurn) return; // stale audio from an interrupted turn
        if (seq !== s.turnSeq) {
          s.turnSeq = seq;
          s.turnId = `t${seq}`;
          s.play.port.postMessage({ type: 'reset' });
          s.playedMs = 0;
        }
        const pcm = buf.slice(4);
        s.agentLevel = Math.max(s.agentLevel, rmsOfPcm16(pcm));
        s.play.port.postMessage({ type: 'audio', pcm }, [pcm]);
        return;
      }
      let msg: Record<string, any>;
      try {
        msg = JSON.parse(ev.data);
      } catch {
        return;
      }
      switch (msg.type) {
        case 'state':
          setCallState(msg.state as CallState);
          if (msg.state !== 'speaking') s.interrupted = false;
          if (msg.state === 'listening') setError(null);
          break;
        case 'transcript_partial':
          setLines((ls) => {
            const last = ls[ls.length - 1];
            if (last?.role === 'user' && last.partial) return [...ls.slice(0, -1), { ...last, text: msg.text }];
            return [...ls, { id: `p-${Date.now()}`, role: 'user', text: msg.text, partial: true }];
          });
          break;
        case 'transcript_final':
          setLines((ls) => {
            const last = ls[ls.length - 1];
            const line: CaptionLine = { id: `u-${msg.turn_id}`, role: 'user', text: msg.text };
            if (last?.role === 'user' && last.partial) return [...ls.slice(0, -1), line];
            return [...ls, line];
          });
          break;
        case 'agent_text': {
          s.turnId = msg.turn_id;
          s.turnSeq = Number(String(msg.turn_id).slice(1)) || s.turnSeq;
          const id = `a-${msg.turn_id}`;
          setLines((ls) => {
            const i = ls.findIndex((l) => l.id === id);
            if (i === -1) return [...ls, { id, role: 'agent', text: msg.text }];
            const next = ls.slice();
            next[i] = { ...next[i], text: `${next[i].text} ${msg.text}` };
            return next;
          });
          break;
        }
        case 'tool_call':
          setTools((ts) => {
            const i = ts.findIndex((t) => t.id === msg.id);
            const ev = msg as unknown as ToolCallEvent;
            if (i === -1) return [...ts, ev];
            const next = ts.slice();
            next[i] = { ...next[i], ...ev };
            return next;
          });
          break;
        case 'memory':
          setMemory(msg.memory as MemoryState);
          setMemoryStatus(msg.status as MemoryStatus);
          break;
        case 'turn_metrics':
          setMetrics((ms) => {
            const i = ms.findIndex((m) => m.turn_id === msg.turn_id);
            if (i === -1) return [...ms, msg as TurnMetrics];
            const next = ms.slice();
            next[i] = msg as TurnMetrics;
            return next;
          });
          break;
        case 'error':
          setError(`${msg.message} (${msg.code})`);
          break;
        case 'call_ended':
          finishCall(msg.reason);
          break;
      }
    },
    [finishCall, setCallState],
  );

  const start = useCallback(async () => {
    const s = r.current;
    if (!s.ended) return;
    setError(null);
    setLines([]);
    setMetrics([]);
    setTools([]);
    setSessionId(null);

    if (!navigator.mediaDevices?.getUserMedia) {
      setError('This browser cannot capture audio. Use a recent Chrome, Edge or Firefox on http://localhost or https.');
      return;
    }
    setCallState('connecting');

    // 1) Microphone permission FIRST: if it is denied, no session is created (spec section 6).
    try {
      s.mic = await navigator.mediaDevices.getUserMedia({
        audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      });
    } catch (err) {
      const name = (err as DOMException)?.name;
      const denied = name === 'NotAllowedError' || name === 'SecurityError';
      setError(
        denied
          ? 'Microphone access was denied. Allow the microphone for this page in your browser settings, then start the call again.'
          : `Could not open a microphone (${name ?? 'error'}). Check that one is connected.`,
      );
      setCallState('error', 'No microphone');
      return;
    }

    try {
      // 2) Session.
      const res = await fetch('/sessions', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        if (body.error === 'setup_required') throw new Error('Add your GROQ_API_KEY to the .env file and restart the server (see the setup card).');
        throw new Error(res.status === 503 ? 'The server is busy. Try again in a moment.' : `Could not create a session (HTTP ${res.status}).`);
      }
      const id = (await res.json()).session_id as string;
      setSessionId(id);

      // 3) Audio graph: capture worklet (sink only, never routed to the speakers) + playback worklet.
      const ctx = new AudioContext({ latencyHint: 'interactive' });
      s.ctx = ctx;
      await ctx.resume();
      await ctx.audioWorklet.addModule('/capture-worklet.js');
      await ctx.audioWorklet.addModule('/playback-worklet.js');
      const source = ctx.createMediaStreamSource(s.mic);
      const capture = new AudioWorkletNode(ctx, 'capture-processor');
      const play = new AudioWorkletNode(ctx, 'playback-processor', { outputChannelCount: [1] });
      s.play = play;
      source.connect(capture);
      play.connect(ctx.destination);
      play.port.onmessage = (e) => {
        if (e.data.type === 'progress' || e.data.type === 'flushed') s.playedMs = e.data.playedMs;
      };
      capture.port.onmessage = (e) => {
        const { pcm, rms } = e.data as { pcm: ArrayBuffer; rms: number };
        s.micLevel = rms;
        if (s.ws?.readyState === WebSocket.OPEN) s.ws.send(pcm);
        // Client-side barge-in: stop playback at once, without waiting for the server round trip.
        // ~100 ms of sustained level is required so a cough or a click does not cut the agent off.
        if (s.state === 'speaking' && !s.interrupted) {
          s.bargeFrames = rms > s.threshold ? s.bargeFrames + 1 : 0;
          if (s.bargeFrames >= BARGE_FRAMES) doInterrupt();
        } else {
          s.bargeFrames = 0;
        }
      };

      // 4) WebSocket.
      s.ended = false;
      s.minAcceptTurn = 0;
      s.turnSeq = 0;
      s.turnId = null;
      const proto = location.protocol === 'https:' ? 'wss' : 'ws';
      const ws = new WebSocket(`${proto}://${location.host}/ws/voice?session_id=${encodeURIComponent(id)}`);
      ws.binaryType = 'arraybuffer';
      s.ws = ws;
      ws.onmessage = onMessage;
      ws.onclose = () => {
        if (!s.ended) {
          s.ended = true;
          setCallState('error', 'Disconnected');
          setError('The connection to the server was lost. The transcript so far was saved.');
          cleanup();
        }
      };
    } catch (err) {
      setError((err as Error)?.message ?? String(err));
      setCallState('error', 'Failed to start');
      s.ended = true;
      cleanup();
    }
  }, [cleanup, doInterrupt, onMessage, setCallState]);

  const end = useCallback(() => {
    const s = r.current;
    if (s.ws?.readyState === WebSocket.OPEN) s.ws.send(JSON.stringify({ type: 'end_call' }));
    // The server replies with call_ended; this is only a safety net.
    setTimeout(() => {
      if (!r.current.ended) finishCall('user_ended');
    }, 1500);
  }, [finishCall]);

  useEffect(() => {
    const onUnload = () => {
      const ws = r.current.ws;
      if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'end_call' }));
    };
    window.addEventListener('beforeunload', onUnload);
    return () => window.removeEventListener('beforeunload', onUnload);
  }, []);

  // After a call ends the socket is gone, but the last memory update may still be running on the
  // server: ask again until it is done.
  useEffect(() => {
    if (memoryStatus !== 'updating' || r.current.ws) return;
    const id = setInterval(loadMemory, 1500);
    return () => clearInterval(id);
  }, [memoryStatus, state, loadMemory]);

  const live = state === 'connecting' || state === 'listening' || state === 'thinking' || state === 'speaking';
  return { state, statusText, live, lines, metrics, tools, error, setError, sessionId, config, level, start, end, memory, memoryStatus, clearMemory };
}
