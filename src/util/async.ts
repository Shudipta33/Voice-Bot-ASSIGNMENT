export class TimeoutError extends Error {
  constructor(
    public readonly stage: string,
    public readonly ms: number,
  ) {
    super(`${stage} timed out after ${ms} ms`);
    this.name = 'TimeoutError';
  }
}

/** Unbounded single-consumer async queue. */
export class AsyncQueue<T> implements AsyncIterable<T> {
  private items: T[] = [];
  private waiters: Array<(r: IteratorResult<T>) => void> = [];
  private closed = false;

  push(item: T): void {
    if (this.closed) return;
    const w = this.waiters.shift();
    if (w) w({ value: item, done: false });
    else this.items.push(item);
  }

  close(): void {
    this.closed = true;
    for (const w of this.waiters.splice(0)) w({ value: undefined as never, done: true });
  }

  [Symbol.asyncIterator](): AsyncIterator<T> {
    return {
      next: () => {
        if (this.items.length) return Promise.resolve({ value: this.items.shift() as T, done: false });
        if (this.closed) return Promise.resolve({ value: undefined as never, done: true });
        return new Promise<IteratorResult<T>>((resolve) => this.waiters.push(resolve));
      },
    };
  }
}

export function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

export function withTimeout<T>(p: Promise<T>, ms: number, stage: string): Promise<T> {
  let timer: NodeJS.Timeout;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new TimeoutError(stage, ms)), ms);
  });
  return Promise.race([p, timeout]).finally(() => clearTimeout(timer));
}

/**
 * Pass items through from `source`. If the FIRST item takes longer than `ms`,
 * call `onTimeout` (to abort the underlying request) and throw TimeoutError.
 */
export async function* firstItemTimeout<T>(
  source: AsyncIterable<T>,
  ms: number,
  stage: string,
  onTimeout: () => void,
): AsyncGenerator<T> {
  const it = source[Symbol.asyncIterator]();
  let first = true;
  try {
    for (;;) {
      let r: IteratorResult<T>;
      if (first) {
        first = false;
        const nextP = it.next();
        nextP.catch(() => {}); // avoid unhandled rejection if we time out first
        let timer: NodeJS.Timeout;
        const timeout = new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            onTimeout();
            reject(new TimeoutError(stage, ms));
          }, ms);
        });
        try {
          r = await Promise.race([nextP, timeout]);
        } finally {
          clearTimeout(timer!);
        }
      } else {
        r = await it.next();
      }
      if (r.done) return;
      yield r.value;
    }
  } finally {
    // Ensure the source is released on early exit.
    try {
      await it.return?.(undefined);
    } catch {
      /* ignore */
    }
  }
}

/** A controller that aborts when `parent` aborts. */
export function childController(parent: AbortSignal): AbortController {
  const ctl = new AbortController();
  if (parent.aborted) ctl.abort();
  else parent.addEventListener('abort', () => ctl.abort(), { once: true });
  return ctl;
}
