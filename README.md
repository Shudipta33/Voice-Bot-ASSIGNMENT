# Voice-Bot

Talk to an AI in the browser. You click **Start Call**, speak, and hear a spoken reply, with live captions, barge-in (talk over it and it stops), a tool call, per-stage latency timing, and every call saved by `session_id`.

It is a **general assistant with long-term memory**: ask it anything, tell it things to keep ("Remember that my exam is on the 5th"), and it remembers them on later calls. After every turn the same LLM folds the exchange into a short memory (summary, keywords, facts you stated) in the background; the memory is saved to `data/memory.json`, added to the system prompt of every turn, and shown live in the **Memory** tab. No domain data is built in: you feed it whatever you want to test with.

```
 BROWSER                                  SERVER (Node + TypeScript)
 ┌───────────┐  16 kHz PCM16 / WS   ┌─────────────────┐   ┌─────┐   ┌──────────────┐
 │ Mic       │ ───────────────────▶ │ Session Manager │──▶│ VAD │──▶│ STT (stream) │
 │ (worklet) │                      │ id·history·state│   └─────┘   └──────┬───────┘
 ├───────────┤                      └───────┬─────────┘      final transcript│
 │ Call UI   │ ◀── captions/status ─────────┤                               ▼
 │ captions  │        (JSON events)         │ events        ┌────────────┐  tool call   ┌───────────────┐
 ├───────────┤                      ┌───────▼─────────┐     │ Agent/LLM  │ ───────────▶ │ Tool Executor │
 │ Speaker   │ ◀── agent audio ──── │ Logs & Metrics  │     │ (streaming)│ ◀─────────── │ get_current_ti│
 │ (worklet) │   [turn_seq][PCM16]  │ → Mongo / files │     └─────┬──────┘  JSON result └───────────────┘
 │ Memory tab│ ◀── memory events ── Memory bank (summary · keywords · facts) ◀── after each turn ── LLM
 └───────────┘                      └─────────────────┘           │ token stream
        ▲                                                         ▼  sentence by sentence
        └───────────────────────── WebSocket out ◀──────────── TTS (stream)
```

State machine: `IDLE → LISTENING → THINKING → SPEAKING → LISTENING`, with barge-in `SPEAKING/THINKING → LISTENING` and `ENDED` reachable from anywhere (`src/session/stateMachine.ts`).

---

> **New laptop?** [SETUP.md](SETUP.md) walks through every install step (Node.js, Ollama + model, Deepgram key) for Windows, macOS and Linux.

## 1. Run it (one Deepgram key + a free local model)

Requirements: **Node 20+**, a recent **Chrome, Edge or Firefox**, a microphone, headphones, and about 3 GB free disk and 4 GB free RAM for the local model.

**Who does what:** Deepgram Nova-3 listens (with live captions) and Deepgram Aura-2 speaks; one Deepgram key covers both. The "brain" is Qwen 2.5 3B running on your own computer through **Ollama**: free, no account, no key, and it supports tool calls.

```bash
# 1. Ollama, once
curl -fsSL https://ollama.com/install.sh | sh      # Windows / Mac: https://ollama.com/download
ollama pull qwen2.5:3b                              # about 2 GB

# 2. The app
cd voice-agent
npm run setup
cp .env.example .env                               # Windows: copy .env.example .env
#    open .env and set DEEPGRAM_API_KEY=...  (https://console.deepgram.com -> API Keys -> Create)
npm start                                          # http://localhost:3000
```

On start the server checks that Ollama is running and the model is downloaded, then loads it into memory. If something is missing, the page shows a setup card with the exact command to run.

**Speed:** a 3B model on a laptop CPU is the slowest part. Expect roughly 1–3 s per reply depending on your machine, so the 1.5 s median target may not be met. `OLLAMA_MODEL=qwen2.5:1.5b` is faster; a free Gemini key (`LLM_PROVIDER=gemini`) is fastest without a GPU.

## 2. Other providers (lower latency)

Groq's Whisper and Orpheus are batch APIs: the transcript arrives when you stop speaking and each sentence's audio arrives whole. For the lowest latency, swap in streaming providers (three keys):

```ini
STT_PROVIDER=deepgram       # Nova-3 streaming STT, live captions   https://console.deepgram.com
LLM_PROVIDER=groq
TTS_PROVIDER=cartesia       # Sonic, streaming audio                https://play.cartesia.ai/keys
DEEPGRAM_API_KEY=...
GROQ_API_KEY=...
CARTESIA_API_KEY=...
```

| Stage | Options | Notes |
|---|---|---|
| STT | `groq`, `deepgram` | `GROQ_STT_MODEL` (default `whisper-large-v3-turbo`), `STT_PROMPT` (vocabulary hint), `DEEPGRAM_STT_MODEL` |
| LLM | `groq`, `anthropic`, `openai` | `GROQ_MODEL` (default `llama-3.3-70b-versatile`), `ANTHROPIC_MODEL`, `OPENAI_MODEL`, `OPENAI_BASE_URL` |
| TTS | `groq`, `cartesia`, `deepgram`, `elevenlabs` | `GROQ_TTS_MODEL`, `GROQ_TTS_VOICE` (autumn, diana, hannah, austin, daniel, troy); `CARTESIA_*`; `DEEPGRAM_TTS_MODEL`; `ELEVENLABS_*` |

> **Read this:** the adapters are tested against faked vendor responses, but not against the live services from this workspace. If a provider returns an HTTP error, the message is logged and shown in the UI; check the model name in `.env` first.

## 3. Demo script (about 2 minutes)

| Say | Shows |
|---|---|
| "Hi, my name is Alex and I work on robotics." | captions, a spoken reply, the Memory tab fills in a moment later |
| "Remember that my exam is on the fifth of December." | the fact appears under *Facts you told it* |
| "What time is it?" | tool call (Tools tab) with a filler line while it runs |
| "Explain what a PID controller does." then talk over the answer | barge-in: audio stops at once, the caption is marked *cut off* |
| End the call, start a new one: "What do you remember about me?" | memory survives between calls |
| Latency tab | per-stage timings and the running median |

Use **Clear memory** in the Memory tab (tap twice) to start fresh.

## 4. Tests

```bash
npm run typecheck
npm test            # 94 tests, about a minute
```

| Area | File |
|---|---|
| State transitions (legal and illegal) | `test/stateMachine.test.ts` |
| VAD, sentence chunking | `test/vad.test.ts`, `test/sentenceBuffer.test.ts` |
| Memory: JSON parsing, saved across calls, pause while the user talks and retry, bad replies, clear | `test/memory.test.ts` |
| Adapters with mocked vendors (Deepgram STT via a fake server, TTS/LLM via fake fetch/clients), provider swap via config | `test/adapters.test.ts` |
| Session pipeline: multi-turn memory, tool call, barge-in (client and server), STT/LLM/TTS errors, tool failure, timeouts, max duration, socket drop | `test/session.test.ts` |
| **Integration:** a WAV file streamed in real time over a real HTTP + WebSocket server, through VAD, pipeline, tool and persistence, then `GET /sessions/:id` | `test/integration.test.ts` |

The integration test's WAV (`test/fixtures/utterance.wav`, regenerate with `npm run fixture`) is a **synthetic speech-like tone, not a human recording**, and it uses a scripted STT. It proves the audio path and pipeline, not transcription accuracy.

## 5. Latency report (median + p90 per stage, 20 turns)

Needs real providers (mock numbers are meaningless).

```bash
npm run gen:audio     # TTS speaks the 20 lines in scripts/test_turns.json -> data/test-audio/NN.wav
npm start             # terminal 1
npm run replay        # terminal 2: streams the 20 WAVs in real time as one call, writes reports/latency-<id>.md
```

Or for already saved sessions: `npm run report -- <session_id>` or `npm run report -- --files`.

How it is measured (also printed in the report):

- **t0 = last audio frame classed as speech**, so the VAD silence wait (default 500 ms) is **included**, as in the spec budget.
- **Total** = t0 until the first agent audio byte is handed to the WebSocket. It excludes the network hop and browser buffering (tens of ms).
- On **tool turns** the first audio is the "Let me check that." filler, so `total_ms` flatters them. The report also gives **`answer_ms`** (first audio of the real answer) and splits tool and non-tool turns. Judge tool turns by `answer_ms`.
- Replayed audio is TTS speech (cleaner than a human voice), so real-mic numbers can differ.

If you store sessions in MongoDB (`MONGODB_URI`), the same numbers come from an aggregation (MongoDB 7.0+):

```js
db.voice_sessions.aggregate([
  { $unwind: "$metrics" },
  { $group: {
      _id: null, n: { $sum: 1 },
      median_total_ms: { $median: { input: "$metrics.total_ms", method: "approximate" } },
      p90_total_ms: { $percentile: { input: "$metrics.total_ms", p: [0.9], method: "approximate" } } } }
])
```

## 6. API and events

| Endpoint / event | Direction | Payload |
|---|---|---|
| `POST /sessions` | client → server | `{}` → `{ session_id }` |
| `WS /ws/voice?session_id=…` | both | binary audio + JSON events |
| audio (binary) | client → server | PCM16 LE, 16 kHz, mono, 20 ms frames |
| `transcript_partial` | server → client | `{ text }` |
| `transcript_final` | server → client | `{ text, turn_id }` |
| `agent_text` | server → client | `{ text, turn_id }` (one per spoken sentence) |
| agent audio (binary) | server → client | `[uint32 BE turn_seq][PCM16 LE 16 kHz mono]`, `turn_seq` = number in `turn_id` |
| `state` | server → client | `{ state }` listening / thinking / speaking (also idle / ended) |
| `interrupt` | client → server | `{ turn_id, played_ms }` |
| `error` | server → client | `{ code, message }` (recoverable) |
| `call_ended` | server → client | `{ reason }` user_ended, silence_timeout, max_duration, ws_closed |
| `tool_call` | server → client | `{ turn_id, id, name, input, state: running/done/error, result?, error?, ms? }` (UI only) |
| `memory` | server → client | `{ status: updating/ready/failed, memory: { summary, keywords, facts, updated_at, exchanges } }` |
| `GET /memory`, `DELETE /memory` | client → server | read what is remembered (plus `status`) / forget everything |
| `GET /sessions/:id` | client → server | `{ session fields…, transcript, metrics, errors }` |

Additions beyond the spec table: `end_call` (client → server, the End Call button), `turn_metrics` (server → client, feeds the latency panel), the 4-byte `turn_seq` prefix on agent audio (lets the client drop stale audio after an interrupt), and `played_ms` on `interrupt`. `GET /health` and `GET /config` are small helpers.

Saved per session: `session` (id, started_at, ended_at, end_reason, config incl. providers/models/prompt version), `turns` (turn_id, role, text, interrupted, tool_calls + results), `metrics` per turn (`vad_end_ms, stt_final_ms, llm_first_token_ms, tts_first_audio_ms, total_ms`, plus `answer_ms, had_tool, tool_ms`), `errors` (stage, code, message, timestamp).

## 7. How the hard parts work

- **Streaming everywhere.** STT partials feed the captions. The LLM streams tokens into a sentence buffer, and each finished sentence goes straight to TTS (the first chunk may cut at a clause, which starts speech earlier). Audio is forwarded chunk by chunk.
- **Barge-in.** The browser detects sustained mic level while the agent speaks, stops playback immediately and sends `interrupt`. The server also runs its own VAD as a backstop. On interrupt the server aborts the LLM request and TTS stream (via `AbortController`), and keeps **only the sentences the user actually heard** in history, using the client's `played_ms`. Later audio frames from the cancelled turn are dropped by `turn_seq`.
- **Errors never end the call.** STT/LLM/TTS failure or timeout → error logged, `error` event, the fallback line is spoken (if TTS still works; otherwise shown as text), back to listening. A tool failure is returned to the LLM as an error result. Noise-only audio never reaches the LLM. A dropped socket is saved as `ws_closed`.
- **Providers behind interfaces** (`src/types.ts`). Adding one means one adapter file plus one `case` in `src/providers/registry.ts`. `test/session.test.ts` runs the unchanged pipeline with a TTS adapter defined inside the test.
- **Audio format is pinned** to 16 kHz mono PCM16 in both directions; the browser worklets resample to and from the device rate.
- **Mic permission is requested before the session is created**, so a denial creates no session (spec section 6).
- **Memory never slows a reply.** The memory update runs after the reply has been spoken. If you start talking while it runs, it is stopped (a local model can only do one thing at a time) and retried a moment later with nothing lost.

## 8. Configuration

All in `.env` (see `.env.example`, which documents every variable). The main ones: provider choice and keys; `VAD_SILENCE_MS` (500), `VAD_MIN_SPEECH_MS`, `VAD_MIN_RMS`; `MAX_CALL_MS`, `SILENCE_TIMEOUT_MS`; `*_TIMEOUT_MS` per stage; `SYSTEM_PROMPT`; `MONGODB_URI` (empty = JSON files in `data/sessions/`); `MEMORY_PATH` (default `data/memory.json`).

## 9. Known limitations (read before demoing)

- **Never run against the real vendors by the author of this code.** The server was verified with mocks, fake vendor servers and a synthetic WAV; the UI was driven end to end in headless Chrome with a fake microphone (Chrome's fake audio device playing `test/fixtures/utterance.wav`), which exercises the audio worklets, captions, tool calls, metrics and barge-in. Expect to fix small things (usually a model name) when you first use real keys.
- **Use headphones.** The browser enables echo cancellation, but speaker bleed can still make the agent interrupt itself. Tune the sensitivity slider.
- **The VAD is an energy detector**, not a model: it may mis-trigger in noisy rooms. It sits behind the `Vad` interface, so a Silero/WebRTC VAD can replace it.
- A new STT connection is opened per utterance (the connect overlaps with the speech itself). Deepgram's `Finalize` reply is not guaranteed, so `finalize()` falls back after a short grace period (`finalizeGraceMs`).
- The latency numbers depend heavily on provider, region and network. The VAD alone uses 500 ms of a 1500 ms budget, so the budget is tight; expect tool turns to need `answer_ms` as their yardstick.
- Out of scope per the brief: telephony, auth, multi-language, voice cloning, horizontal scaling (sessions live in one process), dashboards. History is not trimmed, which is fine for the short calls this targets.
- Memory is one shared memory for whoever uses this server (there are no user accounts). Do not keep confidential data in it; `data/memory.json` is git-ignored.

## 10. Layout

```
src/
  server.ts                 Express + WebSocket endpoint
  config.ts                 env config, default system prompt
  types.ts                  every interface (STT/LLM/TTS/Transport/Store/Tool)
  session/                  session.ts (pipeline), stateMachine.ts, sessionManager.ts
  vad/energyVad.ts          VAD
  pipeline/sentenceBuffer.ts
  providers/{stt,llm,tts}/  adapters + mocks, registry.ts
  tools/                    executor.ts, timeTool.ts (get_current_time)
  memory/memoryBank.ts      long-term memory: background update, saved to data/memory.json
  store/                    fileStore.ts, mongoStore.ts
client/                     the UI: React 19 + Vite + Tailwind v4 (see section 11)
  src/hooks/useVoiceCall.ts   the call engine (mic, WebSocket, playback, barge-in)
  src/components/kokonutui/   ai-voice, liquid-slider, ai-tool-calls (adapted)
  src/components/watermelon/  shimmer-button, step-indicator, continuous-tabs (adapted)
  public/                     the two audio worklets
web/                        plain fallback page (served only if client/dist is missing)
scripts/                    gen-utterances, replay, latency-report, make-fixture-wav, test_turns.json
test/                       unit + integration tests, fixtures
data/memory.json            what it remembers (created on first use, git-ignored)
```

## 11. The UI

A full-screen **welcome page** (Pine background, glass card, lime **Start** disc) opens first. Pressing Start turns the disc itself into the transition: it swells to flood the screen and the app is revealed by a circle growing from the same point, then the panels rise into place one after another. The app uses **liquid glass**: translucent panels with backdrop blur and saturation, a bright top edge and a soft sheen, over a slowly drifting colour field. Tab changes cross-fade with a slight slide and blur. Everything respects the system's "reduce motion" setting.

Three colours, Arial throughout:

| Role | Colour | Why |
|---|---|---|
| Page | Paper `#F5F7F0` | off-white with a slight green tint, calmer than pure white |
| Headings / text | Pine `#1F2B22` | green-black from the same hue family, so text and page blend |
| The button to press | Zest `#C6F135` | lime: the only saturated colour on the page, so **Start call** is unmistakable |

Components (copied from their shadcn registries and adapted, MIT licence):

- **Kokonut UI** `ai-voice`: the round mic button and scrolling waveform, now driven by the real mic level (or the agent's audio level while it speaks). `liquid-slider`: the barge-in sensitivity control. `ai-tool-calls`: the live list of tool calls.
- **Watermelon UI** `shimmer-button`: the Start/End call CTA. `step-indicator`: Listening → Thinking → Speaking, following the server's state. `continuous-tabs`: Memory / Latency / Tools / Tuning.

The Kokonut/Watermelon components use Tailwind's `zinc` and `sky` scales internally; `client/src/index.css` re-points those scales at tints of Pine and Zest, so the copied components take the palette without editing every class.
