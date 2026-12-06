import { describe, expect, it } from 'vitest';
import { SentenceBuffer, cleanForSpeech } from '../src/pipeline/sentenceBuffer';

const run = (tokens: string[], opts?: { firstChunkMinChars?: number }) => {
  const sb = new SentenceBuffer(opts);
  const out: string[] = [];
  for (const t of tokens) out.push(...sb.push(t));
  const tail = sb.flush();
  if (tail) out.push(tail);
  return out;
};

describe('SentenceBuffer', () => {
  it('emits a sentence as soon as the boundary is seen, not at the end of the reply', () => {
    const sb = new SentenceBuffer();
    expect(sb.push('Let me check')).toEqual([]);
    expect(sb.push(' that.')).toEqual([]); // terminator at end of buffer: wait for whitespace
    expect(sb.push(' Hm')).toEqual(['Let me check that.']);
    expect(sb.flush()).toBe('Hm');
  });

  it('splits multiple sentences and keeps order', () => {
    expect(run(['One. ', 'Two! ', 'Three? ', 'Four'])).toEqual(['One.', 'Two!', 'Three?', 'Four']);
  });

  it('does not split decimals or thousands separators', () => {
    expect(run(['It is 1.5 percent and 4,500 dollars. ', 'Done.'])).toEqual(['It is 1.5 percent and 4,500 dollars.', 'Done.']);
  });

  it('may cut the FIRST chunk at a clause boundary once it is long enough', () => {
    // Tokens arrive one at a time from an LLM; the clause is cut as soon as the next token shows the boundary.
    const out = run(['Sure', ' thing', ',', ' I', ' will', ' look', ' that', ' up', '. ', 'Okay.'], { firstChunkMinChars: 10 });
    expect(out[0]).toBe('Sure thing,');
    expect(out[1]).toBe('I will look that up.');
    expect(out.join(' ')).toContain('Okay.');
  });

  it('does not clause-split later chunks', () => {
    const out = run(['Hello there. ', 'First, second, third, and fourth. ']);
    expect(out).toEqual(['Hello there.', 'First, second, third, and fourth.']);
  });

  it('keeps a short first clause intact', () => {
    expect(run(['Yes, ', 'it is on track.'], { firstChunkMinChars: 24 })).toEqual(['Yes, it is on track.']);
  });

  it('flush returns the unterminated tail and then nothing', () => {
    const sb = new SentenceBuffer();
    sb.push('no terminator');
    expect(sb.flush()).toBe('no terminator');
    expect(sb.flush()).toBeNull();
  });
});

describe('cleanForSpeech', () => {
  it('removes markdown the TTS would read aloud', () => {
    expect(cleanForSpeech('**Bold** and `code` with a [link](http://x.y)')).toBe('Bold and code with a link');
    expect(cleanForSpeech('# Title\n\n- item')).toBe('Title - item');
  });
});
