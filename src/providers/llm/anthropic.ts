import Anthropic from '@anthropic-ai/sdk';
import type { LlmAdapter, LlmEvent, LlmRequest } from '../../types';

export interface AnthropicLlmOptions {
  apiKey?: string;
  model: string;
  maxTokens?: number;
  /** Inject a client (tests). */
  client?: any;
}

/** Streams a Messages API call and maps it to provider-neutral LlmEvents. */
export class AnthropicLlm implements LlmAdapter {
  readonly name = 'anthropic';
  private readonly client: any;

  constructor(private readonly o: AnthropicLlmOptions) {
    this.client = o.client ?? new Anthropic({ apiKey: o.apiKey });
  }

  async *stream(req: LlmRequest): AsyncGenerator<LlmEvent> {
    const stream = await this.client.messages.create(
      {
        model: this.o.model,
        max_tokens: this.o.maxTokens ?? 300, // spoken replies are short; also caps worst-case latency
        system: req.system,
        messages: req.messages,
        tools: req.tools.length ? req.tools : undefined,
        stream: true,
      },
      { signal: req.signal },
    );

    let tool: { id: string; name: string; json: string } | null = null;
    let stop: 'end' | 'tool_use' | 'other' = 'end';

    for await (const ev of stream as AsyncIterable<any>) {
      switch (ev.type) {
        case 'content_block_start':
          if (ev.content_block?.type === 'tool_use') {
            tool = { id: ev.content_block.id, name: ev.content_block.name, json: '' };
          }
          break;
        case 'content_block_delta':
          if (ev.delta?.type === 'text_delta') yield { type: 'text', delta: ev.delta.text };
          else if (ev.delta?.type === 'input_json_delta' && tool) tool.json += ev.delta.partial_json ?? '';
          break;
        case 'content_block_stop':
          if (tool) {
            let input: Record<string, unknown> = {};
            try {
              input = tool.json ? JSON.parse(tool.json) : {};
            } catch {
              input = {};
            }
            yield { type: 'tool_use', id: tool.id, name: tool.name, input };
            tool = null;
          }
          break;
        case 'message_delta':
          if (ev.delta?.stop_reason === 'tool_use') stop = 'tool_use';
          else if (ev.delta?.stop_reason && ev.delta.stop_reason !== 'end_turn') stop = 'other';
          break;
      }
    }
    yield { type: 'done', stop };
  }
}
