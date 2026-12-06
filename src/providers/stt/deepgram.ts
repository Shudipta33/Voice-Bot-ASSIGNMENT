import WebSocket from 'ws';
import type { SttAdapter, SttStream } from '../../types';

export interface DeepgramSttOptions {
  apiKey: string;
  model: string;
  /** Override for tests. */
  url?: string;
  /** How long finalize() waits for Deepgram's flush when interim text is still pending. */
  finalizeGraceMs?: number;
}

/**
 * Streaming STT over Deepgram's live WebSocket (linear16, 16 kHz, mono).
 *
 * One WebSocket per utterance, opened at speech start. The VAD only confirms speech after
 * ~200 ms and the connect takes ~100-200 ms, so it overlaps with the speech itself; audio sent
 * before the socket opens is queued (including the VAD pre-roll).
 *
 * finalize(): Deepgram documents that `from_finalize` is NOT guaranteed, so we never wait for it
 * blindly. We resolve (a) immediately if nothing interim is pending, (b) on `from_finalize`, or
 * (c) after a short grace period, using whatever text we have.
 */
export class DeepgramStt implements SttAdapter {
  readonly name = 'deepgram';
  constructor(private readonly o: DeepgramSttOptions) {}

  start(opts: { onPartial: (text: string) => void }): SttStream {
    return new DeepgramSttStream(this.o, opts.onPartial);
  }
}

class DeepgramSttStream implements SttStream {
  private readonly ws: WebSocket;
  private open = false;
  private closed = false;
  private error: Error | null = null;
  private queue: Buffer[] = [];
  private finals: string[] = [];
  private interim = '';
  private finalizeSent = false;
  private pending: { resolve: (t: string) => void; reject: (e: Error) => void; timer?: NodeJS.Timeout } | null = null;

  constructor(
    private readonly o: DeepgramSttOptions,
    private readonly onPartial: (text: string) => void,
  ) {
    const base = o.url ?? 'wss://api.deepgram.com/v1/listen';
    const qs = new URLSearchParams({
      model: o.model,
      encoding: 'linear16',
      sample_rate: '16000',
      channels: '1',
      interim_results: 'true',
      punctuate: 'true',
      smart_format: 'true',
    });
    this.ws = new WebSocket(`${base}?${qs}`, { headers: { Authorization: `Token ${o.apiKey}` } });
    this.ws.on('open', () => {
      this.open = true;
      for (const b of this.queue.splice(0)) this.ws.send(b);
      if (this.finalizeSent) this.ws.send(JSON.stringify({ type: 'Finalize' }));
    });
    this.ws.on('message', (data) => this.onMessage(data.toString()));
    this.ws.on('error', (err) => {
      if (this.closed) return;
      this.error = err;
      if (this.pending && !this.collected()) this.settle(new Error(`Deepgram STT error: ${err.message}`));
      else if (this.pending) this.settle();
    });
    this.ws.on('close', () => {
      this.open = false;
      if (this.pending) this.settle();
    });
  }

  send(pcm: Buffer): void {
    if (this.closed) return;
    if (this.open) this.ws.send(pcm);
    else this.queue.push(pcm);
  }

  finalize(): Promise<string> {
    return new Promise<string>((resolve, reject) => {
      if (this.error && !this.collected()) return reject(new Error(`Deepgram STT error: ${this.error.message}`));
      this.pending = { resolve, reject };
      this.finalizeSent = true;
      if (this.open) this.ws.send(JSON.stringify({ type: 'Finalize' }));

      const nothingPending = this.interim === '' && this.finals.length > 0;
      if (nothingPending) return this.settle();
      this.pending.timer = setTimeout(() => this.settle(), this.o.finalizeGraceMs ?? 600);
    });
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.settle();
    try {
      if (this.ws.readyState === WebSocket.OPEN) {
        this.ws.send(JSON.stringify({ type: 'CloseStream' }));
        this.ws.close();
      } else {
        this.ws.terminate();
      }
    } catch {
      /* ignore */
    }
  }

  private collected(): string {
    return (this.finals.join(' ') || this.interim).trim();
  }

  private settle(err?: Error): void {
    const p = this.pending;
    if (!p) return;
    this.pending = null;
    if (p.timer) clearTimeout(p.timer);
    if (err) p.reject(err);
    else p.resolve(this.collected());
  }

  private onMessage(raw: string): void {
    let msg: any;
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }
    if (msg.type !== 'Results') return;
    const text: string = msg.channel?.alternatives?.[0]?.transcript ?? '';
    if (msg.is_final) {
      if (text) this.finals.push(text);
      this.interim = '';
    } else {
      this.interim = text;
    }
    const live = [...this.finals, this.interim].join(' ').trim();
    if (live && !this.closed) this.onPartial(live);
    if (msg.from_finalize) this.settle();
  }
}
