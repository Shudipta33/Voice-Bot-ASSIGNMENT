import type { ToolDef, ToolSpec } from '../types';
import { TimeoutError, withTimeout } from '../util/async';

export type ToolOutcome =
  | { ok: true; result: unknown; ms: number }
  | { ok: false; error: string; ms: number };

export class ToolExecutor {
  private readonly byName = new Map<string, ToolDef>();

  constructor(
    tools: ToolDef[],
    private readonly timeoutMs: number,
  ) {
    for (const t of tools) this.byName.set(t.spec.name, t);
  }

  specs(): ToolSpec[] {
    return [...this.byName.values()].map((t) => t.spec);
  }

  /** Never throws: failures come back as { ok:false } so the LLM can respond gracefully. */
  async execute(name: string, input: Record<string, unknown>): Promise<ToolOutcome> {
    const started = performance.now();
    const elapsed = () => Math.round(performance.now() - started);
    const tool = this.byName.get(name);
    if (!tool) return { ok: false, error: `Unknown tool "${name}"`, ms: elapsed() };
    try {
      const result = await withTimeout(Promise.resolve(tool.run(input ?? {})), this.timeoutMs, `tool:${name}`);
      return { ok: true, result, ms: elapsed() };
    } catch (err) {
      const message = err instanceof TimeoutError ? `Tool "${name}" timed out` : err instanceof Error ? err.message : String(err);
      return { ok: false, error: message, ms: elapsed() };
    }
  }
}
