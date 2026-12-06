import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const PROMPT_VERSION = 'v2-general-memory';

export const DEFAULT_SYSTEM_PROMPT = `You are Voice-Bot, a friendly and capable voice assistant on a live call. You can help with any topic: questions, explanations, planning, maths, advice, or just conversation.

Style:
- You are speaking out loud. Answer in one to three short sentences unless the user asks for more detail.
- Plain text only: no markdown, lists, symbols or emojis.
- For long ID numbers or codes, write the digits separated by spaces so they are read one by one.
- If the speech seems garbled or ambiguous, ask the user to repeat or confirm.

Memory:
- The user may tell you information to keep, such as names, numbers, dates or records. Acknowledge it briefly. It is saved for later calls automatically.
- When the user asks about something they told you, answer from what you remember. If you do not have it, say so plainly. Never invent details the user did not give you.

Tools:
- Use get_current_time when asked for the time or date.
- You cannot browse the internet. If something depends on very recent events, say your information may be out of date.`;

export interface AppConfig {
  port: number;
  logLevel: 'debug' | 'info' | 'warn' | 'error';
  stt: 'groq' | 'deepgram' | 'mock';
  llm: 'anthropic' | 'openai' | 'groq' | 'gemini' | 'ollama' | 'mock';
  tts: 'groq' | 'cartesia' | 'deepgram' | 'elevenlabs' | 'mock';
  keys: { deepgram?: string; anthropic?: string; openai?: string; elevenlabs?: string; groq?: string; cartesia?: string; gemini?: string };
  models: {
    deepgramStt: string;
    deepgramTts: string;
    anthropic: string;
    openai: string;
    openaiBaseUrl: string;
    elevenlabsVoice: string;
    elevenlabsModel: string;
    groq: string;
    cartesiaModel: string;
    cartesiaVoice: string;
    cartesiaVersion: string;
    gemini: string;
    ollama: string;
    ollamaBaseUrl: string;
    groqStt: string;
    groqTts: string;
    groqVoice: string;
    sttPrompt: string;
  };
  vad: { silenceMs: number; minSpeechMs: number; startGapMs: number; minRms: number; noiseFactor: number; prerollMs: number };
  maxCallMs: number;
  silenceTimeoutMs: number;
  toolTimeoutMs: number;
  sttTimeoutMs: number;
  llmTimeoutMs: number;
  ttsTimeoutMs: number;
  maxToolRounds: number;
  playbackMarginMs: number;
  goodbyeMaxMs: number;
  maxSessions: number;
  systemPrompt: string;
  fallbackLine: string;
  goodbyeLine: string;
  mongoUri?: string;
  mongoDb: string;
  dataDir: string;
  memoryPath: string;
  memoryTimeoutMs: number;
  timezone: string;
}

type Env = Record<string, string | undefined>;

const num = (env: Env, key: string, dflt: number): number => {
  const v = env[key];
  if (v === undefined || v.trim() === '') return dflt;
  const n = Number(v);
  if (!Number.isFinite(n)) throw new Error(`Config ${key} must be a number, got "${v}"`);
  return n;
};
const str = (env: Env, key: string, dflt: string): string => {
  const v = env[key];
  return v === undefined || v.trim() === '' ? dflt : v.trim();
};
const opt = (env: Env, key: string): string | undefined => {
  const v = env[key];
  return v === undefined || v.trim() === '' ? undefined : v.trim();
};
const oneOf = <T extends string>(env: Env, key: string, allowed: readonly T[], dflt: T): T => {
  const v = str(env, key, dflt) as T;
  if (!allowed.includes(v)) throw new Error(`Config ${key} must be one of ${allowed.join(' | ')}, got "${v}"`);
  return v;
};

export function loadConfig(env: Env = process.env): AppConfig {
  const cfg: AppConfig = {
    port: num(env, 'PORT', 3000),
    logLevel: oneOf(env, 'LOG_LEVEL', ['debug', 'info', 'warn', 'error'] as const, 'info'),
    // Default: one free Groq key runs all three stages. "mock" stays available for tests and offline demos.
    // Default: Deepgram hears and speaks (one key); a local Ollama model thinks (no key).
    stt: oneOf(env, 'STT_PROVIDER', ['deepgram', 'groq', 'mock'] as const, 'deepgram'),
    llm: oneOf(env, 'LLM_PROVIDER', ['ollama', 'gemini', 'groq', 'anthropic', 'openai', 'mock'] as const, 'ollama'),
    tts: oneOf(env, 'TTS_PROVIDER', ['deepgram', 'groq', 'cartesia', 'elevenlabs', 'mock'] as const, 'deepgram'),
    keys: {
      deepgram: opt(env, 'DEEPGRAM_API_KEY'),
      anthropic: opt(env, 'ANTHROPIC_API_KEY'),
      openai: opt(env, 'OPENAI_API_KEY'),
      elevenlabs: opt(env, 'ELEVENLABS_API_KEY'),
      groq: opt(env, 'GROQ_API_KEY'),
      cartesia: opt(env, 'CARTESIA_API_KEY'),
      gemini: opt(env, 'GEMINI_API_KEY'),
    },
    models: {
      deepgramStt: str(env, 'DEEPGRAM_STT_MODEL', 'nova-3'),
      deepgramTts: str(env, 'DEEPGRAM_TTS_MODEL', 'aura-2-thalia-en'),
      anthropic: str(env, 'ANTHROPIC_MODEL', 'claude-haiku-5-5'),
      openai: str(env, 'OPENAI_MODEL', 'gpt-4o-mini'),
      openaiBaseUrl: str(env, 'OPENAI_BASE_URL', 'https://api.openai.com/v1').replace(/\/$/, ''),
      elevenlabsVoice: str(env, 'ELEVENLABS_VOICE_ID', '21m00Tcm4TlvDq8ikWAM'),
      elevenlabsModel: str(env, 'ELEVENLABS_MODEL', 'eleven_flash_v2_5'),
      groq: str(env, 'GROQ_MODEL', 'llama-3.3-70b-versatile'),
      cartesiaModel: str(env, 'CARTESIA_MODEL', 'sonic-3.6'),
      cartesiaVoice: str(env, 'CARTESIA_VOICE_ID', 'db6b0ed5-d5d3-463d-ae85-518a07d3c2b4'),
      cartesiaVersion: str(env, 'CARTESIA_VERSION', '2026-08-14'),
      gemini: str(env, 'GEMINI_MODEL', 'gemini-flash-latest'),
      ollama: str(env, 'OLLAMA_MODEL', 'qwen2.5:3b'),
      ollamaBaseUrl: str(env, 'OLLAMA_BASE_URL', 'http://localhost:11434/v1'),
      groqStt: str(env, 'GROQ_STT_MODEL', 'whisper-large-v3-turbo'),
      groqTts: str(env, 'GROQ_TTS_MODEL', 'canopylabs/orpheus-v1-english'),
      groqVoice: str(env, 'GROQ_TTS_VOICE', 'troy'),
      sttPrompt: str(env, 'STT_PROMPT', ''),
    },
    vad: {
      silenceMs: num(env, 'VAD_SILENCE_MS', 500),
      minSpeechMs: num(env, 'VAD_MIN_SPEECH_MS', 200),
      startGapMs: num(env, 'VAD_START_GAP_MS', 120),
      minRms: num(env, 'VAD_MIN_RMS', 400),
      noiseFactor: num(env, 'VAD_NOISE_FACTOR', 3),
      prerollMs: num(env, 'VAD_PREROLL_MS', 300),
    },
    maxCallMs: num(env, 'MAX_CALL_MS', 300_000),
    silenceTimeoutMs: num(env, 'SILENCE_TIMEOUT_MS', 120_000),
    toolTimeoutMs: num(env, 'TOOL_TIMEOUT_MS', 3000),
    sttTimeoutMs: num(env, 'STT_TIMEOUT_MS', 5000),
    llmTimeoutMs: num(env, 'LLM_TIMEOUT_MS', 8000),
    ttsTimeoutMs: num(env, 'TTS_TIMEOUT_MS', 6000),
    maxToolRounds: num(env, 'MAX_TOOL_ROUNDS', 3),
    playbackMarginMs: num(env, 'PLAYBACK_MARGIN_MS', 250),
    goodbyeMaxMs: num(env, 'GOODBYE_MAX_MS', 6000),
    maxSessions: num(env, 'MAX_SESSIONS', 20),
    systemPrompt: str(env, 'SYSTEM_PROMPT', DEFAULT_SYSTEM_PROMPT),
    fallbackLine: str(env, 'FALLBACK_LINE', "Sorry, I didn't catch that, could you repeat?"),
    goodbyeLine: str(env, 'GOODBYE_LINE', 'I have to end the call now. Goodbye.'),
    mongoUri: opt(env, 'MONGODB_URI'),
    mongoDb: str(env, 'MONGODB_DB', 'voice_agent'),
    dataDir: path.resolve(ROOT, str(env, 'DATA_DIR', './data')),
    memoryPath: path.resolve(ROOT, str(env, 'MEMORY_PATH', './data/memory.json')),
    memoryTimeoutMs: num(env, 'MEMORY_TIMEOUT_MS', 30000),
    timezone: str(env, 'TIMEZONE', 'Asia/Kolkata'),
  };
  return cfg;
}

/** Fail fast with a readable message if a selected provider has no key. */
export function assertProviderKeys(cfg: AppConfig): void {
  const missing: string[] = [];
  const groqWhy = [cfg.stt === 'groq' && 'STT', cfg.llm === 'groq' && 'LLM', cfg.tts === 'groq' && 'TTS'].filter(Boolean);
  if (groqWhy.length && !cfg.keys.groq) missing.push(`GROQ_API_KEY (used for ${groqWhy.join(' + ')}; free key: https://console.groq.com/keys)`);
  if (cfg.llm === 'gemini' && !cfg.keys.gemini) missing.push('GEMINI_API_KEY (LLM_PROVIDER=gemini; free key: https://aistudio.google.com/apikey)');
  const dgWhy = [cfg.stt === 'deepgram' && 'STT', cfg.tts === 'deepgram' && 'TTS'].filter(Boolean);
  if (dgWhy.length && !cfg.keys.deepgram) missing.push(`DEEPGRAM_API_KEY (used for ${dgWhy.join(' + ')}; free credit: https://console.deepgram.com)`);
  if (cfg.llm === 'anthropic' && !cfg.keys.anthropic) missing.push('ANTHROPIC_API_KEY (LLM_PROVIDER=anthropic)');
  if (cfg.llm === 'openai' && !cfg.keys.openai) missing.push('OPENAI_API_KEY (LLM_PROVIDER=openai)');
  if (cfg.tts === 'cartesia' && !cfg.keys.cartesia) missing.push('CARTESIA_API_KEY (TTS_PROVIDER=cartesia)');
  if (cfg.tts === 'elevenlabs' && !cfg.keys.elevenlabs) missing.push('ELEVENLABS_API_KEY (TTS_PROVIDER=elevenlabs)');
  if (missing.length) {
    throw new Error(`Missing provider keys:\n  - ${[...new Set(missing)].join('\n  - ')}\nPut them in the .env file next to package.json, then run npm start again.\n(Offline demo without keys: set STT_PROVIDER=mock LLM_PROVIDER=mock TTS_PROVIDER=mock.)`);
  }
}
