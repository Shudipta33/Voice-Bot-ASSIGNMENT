// Browser client: mic capture -> WebSocket -> playback, live captions, status, barge-in.
// Audio contract (pinned on purpose): 16 kHz mono PCM16 in both directions.
//   client -> server : binary frames, 320 samples (20 ms)
//   server -> client : binary frames = [uint32 BE turn_seq][PCM16 LE]
// JSON events are documented in the README.

const $ = (id) => document.getElementById(id);
const el = {
  start: $('startBtn'),
  end: $('endBtn'),
  status: $('status'),
  statusText: $('statusText'),
  captions: $('captions'),
  mock: $('mockBanner'),
  error: $('errorBanner'),
  metrics: $('metrics').querySelector('tbody'),
  barge: $('barge'),
  info: $('sessionInfo'),
};

let ws = null;
let audioCtx = null;
let micStream = null;
let captureNode = null;
let playNode = null;
let sessionId = null;
let ended = true;

let state = 'idle';
let currentTurnId = null;
let currentTurnSeq = 0;
let minAcceptTurn = 0; // audio frames from turns below this are stale (we interrupted them)
let playedMs = 0;
let interrupted = false;
let bargeFrames = 0;
let liveUserEl = null;
const agentEls = new Map();

try {
  const saved = localStorage.getItem('bargeThreshold');
  if (saved) el.barge.value = saved;
} catch {
  /* storage can be unavailable */
}
el.barge.addEventListener('input', () => {
  try {
    localStorage.setItem('bargeThreshold', el.barge.value);
  } catch {
    /* ignore */
  }
});

function setStatus(s, text) {
  state = s;
  el.status.dataset.state = s;
  el.statusText.textContent = text ?? s;
}

function showError(msg) {
  el.error.textContent = msg;
  el.error.classList.toggle('hidden', !msg);
}

function addLine(cls, text) {
  const div = document.createElement('div');
  div.className = `line ${cls}`;
  div.textContent = text;
  el.captions.appendChild(div);
  el.captions.scrollTop = el.captions.scrollHeight;
  return div;
}

// ---------------------------------------------------------------- start / end

async function startCall() {
  showError('');
  el.start.disabled = true;
  el.captions.textContent = '';
  el.metrics.textContent = '';
  el.info.textContent = '';
  agentEls.clear();
  liveUserEl = null;

  if (!navigator.mediaDevices?.getUserMedia) {
    showError('This browser cannot capture audio. Use a recent Chrome, Edge or Firefox on http://localhost or https.');
    el.start.disabled = false;
    return;
  }

  // 1) Mic permission FIRST: if it is denied, no session is created (spec section 6).
  try {
    micStream = await navigator.mediaDevices.getUserMedia({
      audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    });
  } catch (err) {
    const denied = err && (err.name === 'NotAllowedError' || err.name === 'SecurityError');
    showError(
      denied
        ? 'Microphone access was denied. Allow the microphone for this page in your browser settings, then click Start Call again.'
        : `Could not open a microphone (${err?.name ?? 'error'}). Check that one is connected.`,
    );
    setStatus('error', 'no microphone');
    el.start.disabled = false;
    return;
  }

  try {
    const cfg = await (await fetch('/config')).json();
    el.mock.classList.toggle('hidden', !cfg.mock);

    // 2) Create the session.
    const res = await fetch('/sessions', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    if (!res.ok) throw new Error(res.status === 503 ? 'The server is busy. Try again in a moment.' : `Could not create a session (HTTP ${res.status}).`);
    sessionId = (await res.json()).session_id;

    // 3) Audio graph.
    audioCtx = new AudioContext({ latencyHint: 'interactive' });
    await audioCtx.resume();
    await audioCtx.audioWorklet.addModule('capture-worklet.js');
    await audioCtx.audioWorklet.addModule('playback-worklet.js');
    const source = audioCtx.createMediaStreamSource(micStream);
    captureNode = new AudioWorkletNode(audioCtx, 'capture-processor');
    playNode = new AudioWorkletNode(audioCtx, 'playback-processor', { outputChannelCount: [1] });
    source.connect(captureNode); // capture is a sink: it is not connected to the speakers
    playNode.connect(audioCtx.destination);
    captureNode.port.onmessage = onMicFrame;
    playNode.port.onmessage = (e) => {
      if (e.data.type === 'progress' || e.data.type === 'flushed') playedMs = e.data.playedMs;
    };

    // 4) WebSocket.
    ended = false;
    minAcceptTurn = 0;
    currentTurnSeq = 0;
    currentTurnId = null;
    const proto = location.protocol === 'https:' ? 'wss' : 'ws';
    ws = new WebSocket(`${proto}://${location.host}/ws/voice?session_id=${encodeURIComponent(sessionId)}`);
    ws.binaryType = 'arraybuffer';
    ws.onopen = () => {
      el.end.disabled = false;
    };
    ws.onmessage = onMessage;
    ws.onclose = () => {
      if (!ended) {
        setStatus('disconnected', 'Disconnected');
        showError('The connection to the server was lost. The transcript so far was saved.');
        cleanup();
      }
    };
    ws.onerror = () => {};
  } catch (err) {
    showError(err?.message ?? String(err));
    setStatus('error', 'failed to start');
    cleanup();
  }
}

function endCall() {
  if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'end_call' }));
  el.end.disabled = true;
  // The server replies with call_ended; this is only a safety net.
  setTimeout(() => {
    if (!ended) finishCall('user_ended');
  }, 1500);
}

function finishCall(reason) {
  ended = true;
  const labels = {
    user_ended: 'Call ended',
    silence_timeout: 'Call ended (silence timeout)',
    max_duration: 'Call ended (maximum duration)',
    ws_closed: 'Disconnected',
  };
  setStatus('idle', labels[reason] ?? 'Call ended');
  if (sessionId) {
    el.info.innerHTML = `Session <code>${sessionId}</code> saved. <a href="/sessions/${sessionId}" target="_blank" rel="noopener">View transcript and latencies (JSON)</a>`;
  }
  cleanup();
}

function cleanup() {
  try {
    micStream?.getTracks().forEach((t) => t.stop());
  } catch {
    /* ignore */
  }
  try {
    audioCtx?.close();
  } catch {
    /* ignore */
  }
  try {
    if (ws && ws.readyState <= 1) ws.close();
  } catch {
    /* ignore */
  }
  micStream = audioCtx = captureNode = playNode = ws = null;
  el.start.disabled = false;
  el.end.disabled = true;
}

// ---------------------------------------------------------------- mic + barge-in

function onMicFrame(e) {
  const { pcm, rms } = e.data;
  if (ws && ws.readyState === WebSocket.OPEN) ws.send(pcm);

  // Client-side barge-in: stop playback immediately (do not wait for the server round trip).
  // Requires ~100 ms of sustained level so a cough or a click does not cut the agent off.
  if (state === 'speaking' && !interrupted) {
    bargeFrames = rms > Number(el.barge.value) ? bargeFrames + 1 : 0;
    if (bargeFrames >= 5) doInterrupt();
  } else {
    bargeFrames = 0;
  }
}

function doInterrupt() {
  interrupted = true;
  bargeFrames = 0;
  playNode?.port.postMessage({ type: 'flush' });
  minAcceptTurn = currentTurnSeq + 1; // drop in-flight audio from the turn we just cut off
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify({ type: 'interrupt', turn_id: currentTurnId, played_ms: Math.round(playedMs) }));
  }
  const node = agentEls.get(currentTurnId);
  if (node) node.classList.add('interrupted');
}

// ---------------------------------------------------------------- server messages

function onMessage(ev) {
  if (typeof ev.data !== 'string') return onAudioFrame(ev.data);
  let msg;
  try {
    msg = JSON.parse(ev.data);
  } catch {
    return;
  }

  switch (msg.type) {
    case 'state':
      setStatus(msg.state);
      if (msg.state !== 'speaking') interrupted = false;
      if (msg.state === 'listening') showError('');
      break;

    case 'transcript_partial':
      if (!liveUserEl) liveUserEl = addLine('user partial', '');
      liveUserEl.textContent = msg.text;
      el.captions.scrollTop = el.captions.scrollHeight;
      break;

    case 'transcript_final':
      if (!liveUserEl) liveUserEl = addLine('user', '');
      liveUserEl.className = 'line user';
      liveUserEl.textContent = msg.text;
      liveUserEl = null;
      break;

    case 'agent_text': {
      currentTurnId = msg.turn_id;
      currentTurnSeq = Number(String(msg.turn_id).slice(1)) || currentTurnSeq;
      let node = agentEls.get(msg.turn_id);
      if (!node) {
        node = addLine('agent', '');
        agentEls.set(msg.turn_id, node);
      }
      node.textContent = node.textContent ? `${node.textContent} ${msg.text}` : msg.text;
      el.captions.scrollTop = el.captions.scrollHeight;
      break;
    }

    case 'turn_metrics':
      renderMetrics(msg);
      break;

    case 'error':
      showError(`${msg.message} (${msg.code})`);
      break;

    case 'call_ended':
      finishCall(msg.reason);
      break;
  }
}

function onAudioFrame(buf) {
  if (buf.byteLength <= 4 || !playNode) return;
  const seq = new DataView(buf).getUint32(0);
  if (seq < minAcceptTurn) return; // stale audio from an interrupted turn
  if (seq !== currentTurnSeq) {
    currentTurnSeq = seq;
    currentTurnId = `t${seq}`;
    playNode.port.postMessage({ type: 'reset' });
    playedMs = 0;
  }
  const pcm = buf.slice(4);
  playNode.port.postMessage({ type: 'audio', pcm }, [pcm]);
}

function renderMetrics(m) {
  const cell = (v, cls = '') => `<td class="${cls}">${v ?? '-'}</td>`;
  const html =
    `<td>${m.turn_id}${m.had_tool ? ' (tool)' : ''}</td>` +
    cell(m.vad_end_ms) + cell(m.stt_final_ms) + cell(m.llm_first_token_ms) + cell(m.tts_first_audio_ms) +
    cell(m.total_ms, m.total_ms == null ? '' : m.total_ms <= 1500 ? 'good' : 'slow') +
    cell(m.answer_ms) + cell(m.tool_ms || '-');
  let row = el.metrics.querySelector(`tr[data-turn="${m.turn_id}"]`);
  if (!row) {
    row = document.createElement('tr');
    row.dataset.turn = m.turn_id;
    el.metrics.appendChild(row);
  }
  row.innerHTML = html;
}

el.start.addEventListener('click', startCall);
el.end.addEventListener('click', endCall);
window.addEventListener('beforeunload', () => {
  if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'end_call' }));
});
