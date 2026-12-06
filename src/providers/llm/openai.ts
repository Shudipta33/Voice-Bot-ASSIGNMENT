import type { ChatMessage, ContentBlock, LlmAdapter, LlmEvent, LlmRequest } from '../../types';

export interface OpenAiLlmOptions {
  apiKey: string;
  model: string;
  baseUrl: string; // any OpenAI-compatible endpoint
  maxTokens?: number;
  fetchImpl?: typeof fetch;
}

/** Convert our neutral messages into OpenAI chat-completions messages. */
export function toOpenAiMessages(system: string, messages: ChatMessage[]): any[] {
  const out: any[] = [{ role: 'system', content: system }];
  for (const m of messages) {
    if (typeof m.content === 'string') {
      out.push({ role: m.role, content: m.content });
      continue;
    }
    const blocks: ContentBlock[] = m.content;
    if (m.role === 'assistant') {
      const text = blocks.filter((b) => b.type === 'text').map((b: any) => b.text).join('');
      const calls = blocks
        .filter((b) => b.type === 'tool_use')
        .map((b: any) => ({ id: b.id, type: 'function', function: { name: b.name, arguments: JSON.stringify(b.input ?? {}) } }));
      out.push({ role: 'assistant', content: text || null, ...(calls.length ? { tool_calls: calls } : {}) });
    } else {
      for (const b of blocks) {
        if (b.type === 'tool_result') out.push({ role: 'tool', tool_call_id: b.tool_use_id, content: b.content });
      }
      const text = blocks.filter((b) => b.type === 'text').map((b: any) => b.text).join('\n');
      if (text) out.push({ role: 'user', content: text });
    }
  }
  return out;
}

/** OpenAI-compatible streaming chat completions (OpenAI, Groq, and similar). */
export class OpenAiLlm implements LlmAdapter {
  readonly name = 'openai';
  constructor(private readonly o: OpenAiLlmOptions) {}

  async *stream(req: LlmRequest): AsyncGenerator<LlmEvent> {
    const f = this.o.fetchImpl ?? fetch;
    const res = await f(`${this.o.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${this.o.apiKey}` },
      signal: req.signal,
      body: JSON.stringify({
        model: this.o.model,
        stream: true,
        max_tokens: this.o.maxTokens ?? 300,
        messages: toOpenAiMessages(req.system, req.messages),
        tools: req.tools.length
          ? req.tools.map((t) => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.input_schema } }))
          : undefined,
      }),
    });
    if (!res.ok || !res.body) throw new Error(`OpenAI-compatible LLM HTTP ${res.status}: ${(await res.text().catch(() => '')).slice(0, 200)}`);

    const calls = new Map<number, { id: string; name: string; args: string }>();
    let stop: 'end' | 'tool_use' | 'other' = 'end';
    const decoder = new TextDecoder();
    let buf = '';

    for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
      buf += decoder.decode(chunk, { stream: true });
      let nl: number;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line.startsWith('data:')) continue;
        const data = line.slice(5).trim();
        if (!data || data === '[DONE]') continue;
        let json: any;
        try {
          json = JSON.parse(data);
        } catch {
          continue;
        }
        const choice = json.choices?.[0];
        if (!choice) continue;
        const delta = choice.delta ?? {};
        if (typeof delta.content === 'string' && delta.content) yield { type: 'text', delta: delta.content };
        for (const tc of delta.tool_calls ?? []) {
          const cur = calls.get(tc.index) ?? { id: '', name: '', args: '' };
          if (tc.id) cur.id = tc.id;
          if (tc.function?.name) cur.name += tc.function.name;
          if (tc.function?.arguments) cur.args += tc.function.arguments;
          calls.set(tc.index, cur);
        }
        if (choice.finish_reason === 'tool_calls') stop = 'tool_use';
        else if (choice.finish_reason && choice.finish_reason !== 'stop') stop = 'other';
      }
    }
    for (const [, c] of [...calls.entries()].sort((a, b) => a[0] - b[0])) {
      let input: Record<string, unknown> = {};
      try {
        input = c.args ? JSON.parse(c.args) : {};
      } catch {
        input = {};
      }
      yield { type: 'tool_use', id: c.id || `call_${c.name}`, name: c.name, input };
    }
    if (calls.size) stop = 'tool_use';
    yield { type: 'done', stop };
  }
}
