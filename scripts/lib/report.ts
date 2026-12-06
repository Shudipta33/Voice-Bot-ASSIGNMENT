import type { SessionRecord, TurnMetrics } from '../../src/types';
import { median, percentile } from '../../src/util/stats';

const fmt = (n: number | null): string => (n === null ? '-' : String(Math.round(n)));

function row(label: string, values: Array<number | null>): string {
  const clean = values.filter((v): v is number => typeof v === 'number');
  return `| ${label} | ${clean.length} | ${fmt(median(values))} | ${fmt(percentile(values, 90))} | ${fmt(clean.length ? Math.max(...clean) : null)} |`;
}

/** Markdown latency report: median + p90 per stage, split by tool/no-tool turns. */
export function buildReport(records: SessionRecord[], title = 'Latency report'): string {
  const all: TurnMetrics[] = records.flatMap((r) => r.metrics).filter((m) => m.total_ms !== null);
  const plain = all.filter((m) => !m.had_tool);
  const tool = all.filter((m) => m.had_tool);
  const col = (ms: TurnMetrics[], k: keyof TurnMetrics) => ms.map((m) => m[k] as number | null);
  const cfg = records[0]?.config as any;

  const med = median(col(all, 'total_ms'));
  const lines: string[] = [];
  lines.push(`# ${title}`, '');
  lines.push(`- Sessions: ${records.length}, measured turns: ${all.length} (${plain.length} without tool, ${tool.length} with tool)`);
  if (cfg?.providers) {
    lines.push(`- Providers: STT ${cfg.providers.stt}, LLM ${cfg.providers.llm}, TTS ${cfg.providers.tts}; VAD silence ${cfg.vad?.silenceMs} ms`);
  }
  lines.push('');

  lines.push('## Per stage, all turns (ms)', '', '| Stage | n | median | p90 | max |', '|---|---|---|---|---|');
  lines.push(row('VAD end-of-speech (last speech frame -> end detected)', col(all, 'vad_end_ms')));
  lines.push(row('STT final (VAD end -> final transcript)', col(all, 'stt_final_ms')));
  lines.push(row('LLM first token (final transcript -> first token)', col(all, 'llm_first_token_ms')));
  lines.push(row('TTS first audio (first TTS request -> first chunk)', col(all, 'tts_first_audio_ms')));
  lines.push(row('**Total: last speech frame -> first agent audio**', col(all, 'total_ms')), '');

  lines.push('## Split by turn type (ms)', '', '| Turn type | Metric | n | median | p90 | max |', '|---|---|---|---|---|---|');
  const split = (label: string, ms: TurnMetrics[], k: keyof TurnMetrics, name: string) => {
    const r = row(name, col(ms, k)).split('|').map((s) => s.trim());
    return `| ${label} | ${name} | ${r[2]} | ${r[3]} | ${r[4]} | ${r[5]} |`;
  };
  lines.push(split('No tool', plain, 'total_ms', 'total'));
  lines.push(split('Tool', tool, 'total_ms', 'total (first audio = the "Let me check" filler)'));
  lines.push(split('Tool', tool, 'answer_ms', 'answer (first audio of the actual answer)'));
  lines.push(split('Tool', tool, 'tool_ms', 'tool execution'), '');

  lines.push('## Verdict', '');
  if (med === null) {
    lines.push('No complete turns to evaluate.');
  } else {
    const pass = med <= 1500;
    lines.push(`Median total latency: **${fmt(med)} ms** against the 1500 ms target: **${pass ? 'PASS' : 'FAIL'}**${all.length < 20 ? ` (only ${all.length} turns; the acceptance test asks for 20)` : ''}.`);
    const ans = median(col(tool, 'answer_ms'));
    if (ans !== null) lines.push(`On tool turns the actual answer starts at a median of ${fmt(ans)} ms; the filler makes the first audio earlier than that.`);
  }
  lines.push(
    '',
    '## How it is measured',
    '',
    '- t0 = arrival time (server) of the last audio frame the VAD classed as speech. This INCLUDES the VAD silence wait, as the spec budget does.',
    '- Total ends when the first agent audio byte is handed to the WebSocket. It excludes the network hop to the browser and browser audio buffering (typically tens of ms).',
    '- Replayed audio is TTS speech, which is cleaner than a human voice; real-mic numbers can differ slightly.',
  );
  return lines.join('\n');
}
