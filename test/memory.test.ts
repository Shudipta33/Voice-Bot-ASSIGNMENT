import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MemoryBank, parseMemory } from '../src/memory/memoryBank';
import { MockLlm } from '../src/providers/llm/mock';
import { MockStt } from '../src/providers/stt/mock';
import { makeSession, say, waitFor } from './helpers';

const listening = (t: { states(): string[] }) => t.states().filter((s) => s === 'listening').length;

describe('MemoryBank', () => {
  it('parses JSON even when the model wraps it in prose or code fences, and caps sizes', () => {
    const m = parseMemory('Sure! ```json\n{"summary":"Talked about a trip.","keywords":["trip","trip","Goa"],"facts":["Flight is on 12 Dec", 5]}\n```');
    expect(m).toEqual({ summary: 'Talked about a trip.', keywords: ['trip', 'Goa'], facts: ['Flight is on 12 Dec'] });
    expect(parseMemory('no json here')).toBeNull();
  });

  it('remembers facts across calls: saved to disk and put into the next system prompt', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mem-'));
    const file = path.join(dir, 'memory.json');
    const llm = new MockLlm({ firstTokenDelayMs: 1, tokenDelayMs: 0 });
    const bank = new MemoryBank({ llm, file });
    let saved = false;
    bank.subscribe((m, status) => (saved ||= status === 'ready' && m.exchanges === 1)); // 'ready' is sent after the file is written
    bank.remember({ user: 'Remember that my project deadline is Friday.', assistant: 'Got it.' });
    await waitFor(() => saved, 3000, 'update saved');
    expect(bank.get().facts).toContain('my project deadline is Friday.');

    // A new process (a new call tomorrow) loads it back.
    const again = new MemoryBank({ llm, file });
    await again.ready();
    expect(again.promptBlock()).toContain('my project deadline is Friday.');
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('pause() keeps the exchange pending so the next update still includes it', async () => {
    const llm = new MockLlm({ firstTokenDelayMs: 200, tokenDelayMs: 0 });
    const bank = new MemoryBank({ llm, file: null });
    bank.remember({ user: 'My name is Alex.', assistant: 'Nice to meet you.' });
    await new Promise((r) => setTimeout(r, 20));
    bank.pause(); // the user started talking
    await new Promise((r) => setTimeout(r, 50));
    expect(bank.get().exchanges).toBe(0);
    bank.remember({ user: 'My city is Patiala.', assistant: 'Noted.' });
    await waitFor(() => bank.get().exchanges === 2, 3000, 'both exchanges merged');
    expect(bank.get().facts).toEqual(expect.arrayContaining(['My name is Alex.', 'My city is Patiala.']));
  });

  it('a bad model reply leaves the old memory untouched', async () => {
    const llm = new MockLlm({ firstTokenDelayMs: 1, tokenDelayMs: 0, responder: () => [{ type: 'text', delta: 'I cannot do that.' }] });
    const bank = new MemoryBank({ llm, file: null });
    const states: string[] = [];
    bank.subscribe((_m, s) => states.push(s));
    bank.remember({ user: 'My name is Alex.', assistant: 'Hi.' });
    await waitFor(() => states.includes('failed'), 3000, 'failed');
    expect(bank.get().exchanges).toBe(0);
  });

  it('clear() wipes everything', async () => {
    const llm = new MockLlm({ firstTokenDelayMs: 1, tokenDelayMs: 0 });
    const bank = new MemoryBank({ llm, file: null });
    bank.remember({ user: 'My name is Alex.', assistant: 'Hi.' });
    await waitFor(() => bank.get().exchanges === 1, 3000, 'update');
    await bank.clear();
    expect(bank.get()).toMatchObject({ summary: '', keywords: [], facts: [], exchanges: 0 });
    expect(bank.promptBlock()).toBe('');
  });
});

describe('memory inside a call', () => {
  it('a fact told on one turn is in the system prompt of a later turn, and the client is told', async () => {
    const { session, transport, llm } = makeSession({
      memory: true,
      stt: new MockStt({ finalizeDelayMs: 5, lines: ['Remember that my project deadline is Friday.', 'What do you remember about me?'] }),
    });
    say(session);
    await waitFor(() => listening(transport) === 2, 5000, 'turn 1');
    await waitFor(() => transport.of('memory').some((m) => m.status === 'ready' && m.memory.facts.length > 0), 3000, 'memory event');

    say(session);
    await waitFor(() => listening(transport) === 3, 5000, 'turn 2');
    const lastAnswerCall = llm.calls.length; // calls are recorded for memory updates too
    expect(lastAnswerCall).toBeGreaterThan(2);
    expect(transport.of('agent_text').map((m) => m.text).join(' ')).toMatch(/my project deadline is Friday/);
  });
});

describe('MemoryBank retry', () => {
  it('a paused update is retried on its own, even if nothing else is said', async () => {
    const llm = new MockLlm({ firstTokenDelayMs: 100, tokenDelayMs: 0 });
    const bank = new MemoryBank({ llm, file: null });
    bank.remember({ user: 'My name is Alex.', assistant: 'Hi.' });
    await new Promise((r) => setTimeout(r, 20));
    bank.pause(); // and then the call ends: no more remember() calls
    await waitFor(() => bank.get().exchanges === 1, 5000, 'retried');
    expect(bank.get().facts).toContain('My name is Alex.');
  });
});
