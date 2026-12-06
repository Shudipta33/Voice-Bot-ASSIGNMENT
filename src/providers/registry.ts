import type { AppConfig } from '../config';
import type { LlmAdapter, SttAdapter, TtsAdapter } from '../types';
import { DeepgramStt } from './stt/deepgram';
import { MockStt } from './stt/mock';
import { AnthropicLlm } from './llm/anthropic';
import { OpenAiLlm } from './llm/openai';
import { MockLlm } from './llm/mock';
import { DeepgramTts } from './tts/deepgram';
import { ElevenLabsTts } from './tts/elevenlabs';
import { MockTts } from './tts/mock';
import { CartesiaTts } from './tts/cartesia';
import { GroqStt } from './stt/groq';
import { GroqTts } from './tts/groq';

export interface Providers {
  stt: SttAdapter;
  llm: LlmAdapter;
  tts: TtsAdapter;
}

/**
 * The ONLY place that knows which vendors exist.
 * To add a provider: write one adapter implementing the interface in ../types, add one `case` here,
 * and add the value to the matching union in config.ts. The pipeline itself never changes.
 */
export function createProviders(cfg: AppConfig): Providers {
  const stt: SttAdapter = (() => {
    switch (cfg.stt) {
      case 'groq':
        return new GroqStt({ apiKey: cfg.keys.groq!, model: cfg.models.groqStt, prompt: cfg.models.sttPrompt, language: 'en' });
      case 'deepgram':
        return new DeepgramStt({ apiKey: cfg.keys.deepgram!, model: cfg.models.deepgramStt });
      case 'mock':
        return new MockStt();
    }
  })();

  const llm: LlmAdapter = (() => {
    switch (cfg.llm) {
      case 'anthropic':
        return new AnthropicLlm({ apiKey: cfg.keys.anthropic, model: cfg.models.anthropic });
      case 'openai':
        return new OpenAiLlm({ apiKey: cfg.keys.openai!, model: cfg.models.openai, baseUrl: cfg.models.openaiBaseUrl });
      case 'groq': // Groq exposes an OpenAI-compatible API, so the same adapter is reused
        return new OpenAiLlm({ apiKey: cfg.keys.groq!, model: cfg.models.groq, baseUrl: 'https://api.groq.com/openai/v1' });
      case 'gemini': // Google's OpenAI-compatible endpoint: same adapter, different base URL
        return new OpenAiLlm({
          apiKey: cfg.keys.gemini!,
          model: cfg.models.gemini,
          baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
        });
      case 'ollama': // a model running on this computer: no key, no account, OpenAI-compatible API
        return new OpenAiLlm({ apiKey: 'ollama', model: cfg.models.ollama, baseUrl: cfg.models.ollamaBaseUrl.replace(/\/$/, '') });
      case 'mock':
        return new MockLlm();
    }
  })();

  const tts: TtsAdapter = (() => {
    switch (cfg.tts) {
      case 'groq':
        return new GroqTts({ apiKey: cfg.keys.groq!, model: cfg.models.groqTts, voice: cfg.models.groqVoice });
      case 'deepgram':
        return new DeepgramTts({ apiKey: cfg.keys.deepgram!, model: cfg.models.deepgramTts });
      case 'elevenlabs':
        return new ElevenLabsTts({
          apiKey: cfg.keys.elevenlabs!,
          voiceId: cfg.models.elevenlabsVoice,
          model: cfg.models.elevenlabsModel,
        });
      case 'cartesia':
        return new CartesiaTts({
          apiKey: cfg.keys.cartesia!,
          model: cfg.models.cartesiaModel,
          voiceId: cfg.models.cartesiaVoice,
          version: cfg.models.cartesiaVersion,
        });
      case 'mock':
        return new MockTts();
    }
  })();

  return { stt, llm, tts };
}
