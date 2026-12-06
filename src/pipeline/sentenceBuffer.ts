/**
 * Turns a token stream into speakable chunks.
 * - Normal chunks end at a sentence terminator followed by whitespace ("1.5" and "4,500" never split).
 * - The FIRST chunk may also end at a clause boundary (", ; :") once it is long enough, so TTS
 *   can start earlier. That is the main latency lever on the LLM -> TTS hop.
 */
export class SentenceBuffer {
  private buf = '';
  private emittedFirst = false;

  constructor(private readonly opts: { firstChunkMinChars?: number } = {}) {}

  push(delta: string): string[] {
    this.buf += delta;
    const out: string[] = [];
    for (;;) {
      const chunk = this.takeOne();
      if (chunk === null) break;
      out.push(chunk);
    }
    return out;
  }

  flush(): string | null {
    const rest = this.buf.trim();
    this.buf = '';
    if (!rest) return null;
    this.emittedFirst = true;
    return rest;
  }

  private takeOne(): string | null {
    const sentence = /[.!?]+["')\]]*\s/.exec(this.buf);
    if (sentence) return this.cut(sentence.index + sentence[0].length);

    if (!this.emittedFirst) {
      const min = this.opts.firstChunkMinChars ?? 24;
      const clause = /[,;:]\s/g;
      let m: RegExpExecArray | null;
      while ((m = clause.exec(this.buf))) {
        if (m.index + 1 >= min) return this.cut(m.index + m[0].length);
      }
    }
    const nl = this.buf.indexOf('\n');
    if (nl >= 0) return this.cut(nl + 1);
    return null;
  }

  private cut(end: number): string | null {
    const chunk = this.buf.slice(0, end).trim();
    this.buf = this.buf.slice(end);
    if (!chunk) return this.takeOne();
    this.emittedFirst = true;
    return chunk;
  }
}

/** Strip markup an LLM may emit despite instructions; TTS would read it aloud. */
export function cleanForSpeech(text: string): string {
  return text
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/[*_`#>~]+/g, '')
    .replace(/\[(.*?)\]\(.*?\)/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
}
