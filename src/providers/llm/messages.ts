import type { ChatMessage, ContentBlock } from '../../types';

const toBlocks = (c: string | ContentBlock[]): ContentBlock[] => (typeof c === 'string' ? [{ type: 'text', text: c }] : c);

/**
 * Providers require alternating roles. Barge-in can leave two user messages in a row
 * (e.g. a tool_result followed by the user's next sentence), so merge them.
 * tool_result blocks are kept first, as the Anthropic API requires.
 */
export function normalizeMessages(msgs: ChatMessage[]): ChatMessage[] {
  const out: ChatMessage[] = [];
  for (const m of msgs) {
    const last = out[out.length - 1];
    if (last && last.role === m.role) {
      const merged = [...toBlocks(last.content), ...toBlocks(m.content)];
      out[out.length - 1] = {
        role: m.role,
        content: [...merged.filter((b) => b.type === 'tool_result'), ...merged.filter((b) => b.type !== 'tool_result')],
      };
    } else {
      out.push({ role: m.role, content: typeof m.content === 'string' ? m.content : [...m.content] });
    }
  }
  return out;
}
