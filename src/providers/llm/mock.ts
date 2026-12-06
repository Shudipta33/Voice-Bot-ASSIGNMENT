import type { ChatMessage, LlmAdapter, LlmEvent, LlmRequest } from '../../types';
import { MEMORY_MARKER } from '../../memory/memoryBank';

export type MockResponder = (messages: ChatMessage[], system: string) => Array<Exclude<LlmEvent, { type: 'done' }>>;

function textOf(m: ChatMessage): string {
  if (typeof m.content === 'string') return m.content;
  return m.content
    .filter((b) => b.type === 'text')
    .map((b: any) => b.text)
    .join(' ');
}

/** Facts the mock memory keeps: sentences where the user states or asks to remember something. */
function factsIn(text: string): string[] {
  return text
    .split(/(?<=[.!?])\s+/)
    .map((t) => t.replace(/^(please\s+)?remember( that)?\s*/i, '').trim())
    .filter((t) => /\b(my|our|is|are|was|remember|due|deadline|called|named)\b/i.test(t) && t.length > 3);
}

/** Rule-based stand-in for the memory LLM call: deterministic, so tests can assert on it. */
function mockMemory(messages: ChatMessage[]): string {
  const prompt = textOf(messages[messages.length - 1]);
  let current = { summary: '', keywords: [] as string[], facts: [] as string[] };
  const m = /Current memory:\n(\{.*\})/.exec(prompt);
  if (m) {
    try {
      current = JSON.parse(m[1]);
    } catch {
      /* keep empty */
    }
  }
  const userLines = [...prompt.matchAll(/^User: (.*)$/gm)].map((x) => x[1]);
  const facts = [...current.facts, ...userLines.flatMap(factsIn)];
  const words = userLines
    .join(' ')
    .split(/[^A-Za-z0-9-]+/)
    .filter((w) => w.length > 4 || /^[A-Z0-9]/.test(w))
    .filter((w) => !/^(about|could|would|there|their|which|remember|please|what|that|this|with)$/i.test(w));
  const keywords = [...new Set([...current.keywords, ...words.map((w) => w.toLowerCase())])].slice(0, 12);
  return JSON.stringify({ summary: keywords.length ? `The user talked about ${keywords.slice(0, 5).join(', ')}.` : '', keywords, facts });
}

/** Rule-based stand-in for an LLM so the whole pipeline (incl. tool calling and memory) runs without keys. */
export const defaultResponder: MockResponder = (messages, system) => {
  if (system.includes(MEMORY_MARKER)) return [{ type: 'text', delta: mockMemory(messages) }];
  const last = messages[messages.length - 1];
  if (typeof last.content !== 'string') {
    const result = last.content.find((b) => b.type === 'tool_result') as any;
    if (result) {
      if (result.is_error) return [{ type: 'text', delta: 'Sorry, that tool is not working right now. Please try again in a moment.' }];
      try {
        const j = JSON.parse(result.content);
        if (j.local) return [{ type: 'text', delta: `It is ${j.local}.` }];
      } catch {
        /* fall through */
      }
      return [{ type: 'text', delta: 'Done.' }];
    }
  }
  const text = textOf(last);
  if (/\b(time|date|today)\b/i.test(text)) {
    return [{ type: 'text', delta: 'Let me check that. ' }, { type: 'tool_use', id: 'mock_time', name: 'get_current_time', input: {} }];
  }
  if (/\b(what do you remember|do you remember|what did i tell you)\b/i.test(text)) {
    const facts = /Facts the user told you:\n([\s\S]*)$/.exec(system)?.[1];
    if (!facts) return [{ type: 'text', delta: 'I do not have anything saved yet.' }];
    const list = facts.split('\n').map((l) => l.replace(/^- /, '').trim()).filter(Boolean);
    return [{ type: 'text', delta: `You told me: ${list.join('. ')}.` }];
  }
  if (/^(please\s+)?remember\b/i.test(text)) return [{ type: 'text', delta: 'Got it, I will remember that.' }];
  return [{ type: 'text', delta: `You said: ${text.replace(/[.?!]+$/, '')}. This is the offline demo; add an API key for real answers.` }];
};

export interface MockLlmOptions {
  responder?: MockResponder;
  firstTokenDelayMs?: number;
  tokenDelayMs?: number;
  /** Throw before yielding anything, to simulate an LLM outage. */
  failWith?: Error;
}

export class MockLlm implements LlmAdapter {
  readonly name = 'mock';
  /** Message lists received, newest last. Handy in tests. */
  readonly calls: ChatMessage[][] = [];
  constructor(private readonly o: MockLlmOptions = {}) {}

  async *stream(req: LlmRequest): AsyncGenerator<LlmEvent> {
    this.calls.push(JSON.parse(JSON.stringify(req.messages)));
    if (this.o.failWith) throw this.o.failWith;
    const events = (this.o.responder ?? defaultResponder)(req.messages, req.system);
    await wait(this.o.firstTokenDelayMs ?? 60, req.signal);
    for (const ev of events) {
      if (req.signal.aborted) return;
      if (ev.type === 'text') {
        for (const tok of ev.delta.match(/\S+\s*/g) ?? []) {
          if (req.signal.aborted) return;
          yield { type: 'text', delta: tok };
          await wait(this.o.tokenDelayMs ?? 8, req.signal);
        }
      } else {
        yield ev;
      }
    }
    yield { type: 'done', stop: events.some((e) => e.type === 'tool_use') ? 'tool_use' : 'end' };
  }
}

function wait(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const t = setTimeout(resolve, ms);
    signal.addEventListener(
      'abort',
      () => {
        clearTimeout(t);
        resolve();
      },
      { once: true },
    );
  });
}
