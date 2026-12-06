import { describe, expect, it } from 'vitest';
import { median, percentile } from '../src/util/stats';
import { buildReport } from '../scripts/lib/report';
import type { SessionRecord, TurnMetrics } from '../src/types';

describe('stats', () => {
  it('median and p90 with interpolation', () => {
    expect(median([1, 2, 3])).toBe(2);
    expect(median([1, 2, 3, 4])).toBe(2.5);
    expect(percentile([10, 20, 30, 40, 50, 60, 70, 80, 90, 100], 90)).toBeCloseTo(91);
  });
  it('ignores nulls and handles empty / single input', () => {
    expect(median([null, 5, undefined, 7])).toBe(6);
    expect(median([])).toBeNull();
    expect(percentile([42], 90)).toBe(42);
  });
});

describe('latency report', () => {
  const m = (turn: number, total: number, tool = false): TurnMetrics => ({
    turn_id: `t${turn}`, vad_end_ms: 500, stt_final_ms: 100, llm_first_token_ms: 300, tts_first_audio_ms: 200,
    total_ms: total, answer_ms: tool ? total + 900 : total, had_tool: tool, tool_ms: tool ? 40 : 0,
  });
  const rec = (metrics: TurnMetrics[]): SessionRecord => ({
    session_id: 's', started_at: '', ended_at: null, end_reason: null,
    config: { providers: { stt: 'a', llm: 'b', tts: 'c' }, vad: { silenceMs: 500 } }, turns: [], metrics, errors: [],
  });

  it('reports PASS when the median is within 1500 ms and splits tool turns out', () => {
    const md = buildReport([rec([m(1, 1200), m(2, 1300), m(3, 1400), m(4, 1100, true)])]);
    expect(md).toMatch(/PASS/);
    expect(md).toMatch(/only 4 turns; the acceptance test asks for 20/);
    expect(md).toContain('answer (first audio of the actual answer)');
  });

  it('reports FAIL honestly when the median is over budget', () => {
    expect(buildReport([rec([m(1, 1800), m(2, 1700), m(3, 1900)])])).toMatch(/FAIL/);
  });
});
