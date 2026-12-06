import fs from 'node:fs/promises';
import path from 'node:path';
import type { LlmAdapter } from '../types';
import { withTimeout } from '../util/async';
import { silentLogger, type Logger } from '../util/log';

/**
 * What the assistant remembers between turns AND between calls.
 *
 * After each exchange, the same LLM is asked (in the background, after the reply has been spoken)
 * to fold the new exchange into a short running memory: a summary, keywords, and facts the user
 * stated. The memory is saved to disk and added to the system prompt of every turn, so anything
 * the user "feeds" the assistant on one call is still known on the next.
 */
export interface MemoryState {
  summary: string;
  keywords: string[];
  facts: string[];
  updated_at: string | null;
  exchanges: number;
}

export interface Exchange {
  user: string;
  assistant: string;
}

export const EMPTY_MEMORY: MemoryState = { summary: '', keywords: [], facts: [], updated_at: null, exchanges: 0 };

/** Marker the mock LLM uses to recognise a memory request. */
export const MEMORY_MARKER = '[[memory-update]]';

const LIMITS = { summaryChars: 600, keywords: 12, facts: 25, factChars: 160 };

export const MEMORY_SYSTEM_PROMPT = `${MEMORY_MARKER}
You maintain the long-term memory of a voice assistant. You receive the current memory as JSON and
the newest exchanges between the user and the assistant. Return the UPDATED memory as one JSON
object and nothing else, in exactly this shape:
{"summary": "...", "keywords": ["..."], "facts": ["..."]}

Rules:
- summary: at most 3 short sentences about what the user has talked about and wants, across all conversations.
- keywords: up to 12 short topic words or names, most important first.
- facts: up to 25 short standalone facts the USER stated or asked to remember (names, numbers, dates,
  preferences, data they gave). Keep exact names and numbers. Drop facts the user corrected or withdrew.
- Keep older content unless the new exchanges replace it. Never invent anything that was not said.
- Ignore small talk that carries no information.`;

export type MemoryListener = (m: MemoryState, status: 'updating' | 'ready' | 'failed') => void;

export class MemoryBank {
  private state: MemoryState = { ...EMPTY_MEMORY };
  private pending: Exchange[] = [];
  private running: AbortController | null = null;
  private chain: Promise<void> = Promise.resolve();
  private readonly listeners = new Set<MemoryListener>();
  private loaded: Promise<void>;
  private lastStatus: 'updating' | 'ready' | 'failed' = 'ready';

  constructor(
    private readonly o: {
      llm: LlmAdapter;
      /** null = keep in memory only (tests). */
      file: string | null;
      timeoutMs?: number;
      log?: Logger;
    },
  ) {
    this.loaded = this.load();
  }

  get(): MemoryState {
    return JSON.parse(JSON.stringify(this.state));
  }

  /** Whether a background update is running right now (for clients that poll after a call). */
  status(): 'updating' | 'ready' | 'failed' {
    return this.lastStatus;
  }

  ready(): Promise<void> {
    return this.loaded;
  }

  subscribe(fn: MemoryListener): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  /** Text appended to the assistant's system prompt. Empty when nothing is remembered yet. */
  promptBlock(): string {
    const m = this.state;
    if (!m.summary && m.facts.length === 0) return '';
    const facts = m.facts.length ? `\nFacts the user told you:\n${m.facts.map((f) => `- ${f}`).join('\n')}` : '';
    return `\n\nWhat you remember from earlier conversations (use it naturally, do not recite it unless asked):\nSummary: ${m.summary || '(none yet)'}${facts}`;
  }

  /** Queue an exchange; it is merged in the background. Call `pause()` when the user starts speaking. */
  remember(ex: Exchange): void {
    const user = ex.user.trim();
    const assistant = ex.assistant.trim();
    if (!user) return;
    this.pending.push({ user, assistant });
    this.schedule();
  }

  /**
   * Stop an in-flight update (the user started talking; a local model can only do one thing at a
   * time and the live reply matters more). Its exchanges stay pending and go into the next update.
   */
  pause(): void {
    this.running?.abort();
  }

  async clear(): Promise<MemoryState> {
    this.pause();
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = null;
    this.pending = [];
    this.state = { ...EMPTY_MEMORY };
    await this.save();
    this.emit('ready');
    return this.get();
  }

  // ------------------------------------------------------------------ internals

  private retryTimer: NodeJS.Timeout | null = null;
  private retryLater(): void {
    if (this.retryTimer) return;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      if (this.pending.length) this.schedule();
    }, 2500);
    this.retryTimer.unref?.();
  }

  private schedule(): void {
    this.chain = this.chain.then(() => this.runUpdate()).catch(() => undefined);
  }

  private async runUpdate(): Promise<void> {
    await this.loaded;
    if (this.pending.length === 0) return;
    const batch = this.pending.slice();
    const ctl = new AbortController();
    this.running = ctl;
    this.emit('updating');
    try {
      const text = await withTimeout(this.ask(batch, ctl.signal), this.o.timeoutMs ?? 30000, 'memory');
      if (ctl.signal.aborted) {
        // pause() stopped it and the model returned quietly: postponed, not failed.
        this.emit('ready');
        this.retryLater();
        return;
      }
      const next = parseMemory(text);
      if (!next) throw new Error('memory reply was not valid JSON');
      this.pending = this.pending.slice(batch.length);
      this.state = {
        ...next,
        updated_at: new Date().toISOString(),
        exchanges: this.state.exchanges + batch.length,
      };
      await this.save();
      this.emit('ready');
    } catch (err) {
      const paused = ctl.signal.aborted; // pause() was called: not a failure, just postponed
      ctl.abort();
      if (!paused) {
        (this.o.log ?? silentLogger).warn(`memory update skipped: ${err instanceof Error ? err.message : err}`);
        // Keep the newest exchanges for a retry next turn, but never let a broken model grow this forever.
        this.pending = this.pending.slice(-10);
      }
      this.emit(paused ? 'ready' : 'failed');
      // Postponed work must not be lost if the conversation stops right here (e.g. the call ends):
      // try again shortly. If the user is still talking, pause() simply postpones it again.
      if (paused) this.retryLater();
    } finally {
      if (this.running === ctl) this.running = null;
    }
  }

  private async ask(batch: Exchange[], signal: AbortSignal): Promise<string> {
    const current = { summary: this.state.summary, keywords: this.state.keywords, facts: this.state.facts };
    const lines = batch.map((e) => `User: ${e.user}\nAssistant: ${e.assistant || '(no reply)'}`).join('\n\n');
    let out = '';
    for await (const ev of this.o.llm.stream({
      system: MEMORY_SYSTEM_PROMPT,
      messages: [{ role: 'user', content: `Current memory:\n${JSON.stringify(current)}\n\nNew exchanges:\n${lines}\n\nReturn the updated memory JSON.` }],
      tools: [],
      signal,
    })) {
      if (signal.aborted) break;
      if (ev.type === 'text') out += ev.delta;
    }
    return out;
  }

  private emit(status: 'updating' | 'ready' | 'failed'): void {
    this.lastStatus = status;
    const snap = this.get();
    for (const fn of this.listeners) {
      try {
        fn(snap, status);
      } catch {
        /* a listener must never break memory */
      }
    }
  }

  private async load(): Promise<void> {
    if (!this.o.file) return;
    try {
      const raw = JSON.parse(await fs.readFile(this.o.file, 'utf8'));
      const parsed = parseMemory(JSON.stringify(raw));
      if (parsed) this.state = { ...parsed, updated_at: raw.updated_at ?? null, exchanges: Number(raw.exchanges) || 0 };
    } catch {
      /* no memory yet */
    }
  }

  private async save(): Promise<void> {
    if (!this.o.file) return;
    await fs.mkdir(path.dirname(this.o.file), { recursive: true });
    const tmp = `${this.o.file}.${process.pid}.${Date.now()}.tmp`;
    await fs.writeFile(tmp, JSON.stringify(this.state, null, 2));
    await fs.rename(tmp, this.o.file);
  }
}

/** Pull the first JSON object out of a model reply (models sometimes wrap it in prose or code fences). */
export function parseMemory(text: string): Omit<MemoryState, 'updated_at' | 'exchanges'> | null {
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start === -1 || end <= start) return null;
  let j: any;
  try {
    j = JSON.parse(text.slice(start, end + 1));
  } catch {
    return null;
  }
  if (!j || typeof j !== 'object') return null;
  const strings = (v: unknown, max: number, chars = 80) =>
    Array.isArray(v)
      ? [...new Set(v.filter((x) => typeof x === 'string').map((x: string) => x.trim().slice(0, chars)).filter(Boolean))].slice(0, max)
      : [];
  return {
    summary: typeof j.summary === 'string' ? j.summary.trim().slice(0, LIMITS.summaryChars) : '',
    keywords: strings(j.keywords, LIMITS.keywords, 40),
    facts: strings(j.facts, LIMITS.facts, LIMITS.factChars),
  };
}
