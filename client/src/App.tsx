import { AnimatePresence, MotionConfig, motion, useReducedMotion } from 'motion/react';
import { type ReactNode, useEffect, useMemo, useRef, useState } from 'react';
import { Backdrop } from '@/components/Backdrop';
import { type RevealOrigin, Welcome } from '@/components/Welcome';
import { TbBrain, TbEar, TbVolume } from 'react-icons/tb';
import AI_Voice from '@/components/kokonutui/ai-voice';
import AIToolCalls, { type ToolCallItem } from '@/components/kokonutui/ai-tool-calls';
import LiquidSlider from '@/components/kokonutui/liquid-slider';
import { ContinuousTabs } from '@/components/watermelon/continuous-tabs';
import { ShimmerButton } from '@/components/watermelon/shimmer-button';
import { StepIndicator, type Step } from '@/components/watermelon/step-indicator';
import { type CaptionLine, type ToolCallEvent, type TurnMetrics, useVoiceCall } from '@/hooks/useVoiceCall';
import { cn } from '@/lib/utils';

const BUDGET_MS = 1500;

const STEPS: Step[] = [
  { id: 'listening', label: 'Listening', icon: TbEar },
  { id: 'thinking', label: 'Thinking', icon: TbBrain },
  { id: 'speaking', label: 'Speaking', icon: TbVolume },
];
const STEP_INDEX: Record<string, number> = { listening: 0, thinking: 1, speaking: 2 };

const TABS = [
  { id: 'memory', label: 'Memory' },
  { id: 'latency', label: 'Latency' },
  { id: 'tools', label: 'Tools' },
  { id: 'tuning', label: 'Tuning' },
];

function loadThreshold(): number {
  try {
    const v = Number(localStorage.getItem('bargeThreshold'));
    if (v >= 0.005 && v <= 0.1) return v;
  } catch {
    /* storage can be unavailable */
  }
  return 0.03;
}

type Phase = 'welcome' | 'revealing' | 'ready';
const REVEAL_EASE = [0.7, 0, 0.2, 1] as const;

/** Content that rises into place, staggered, once the reveal has started. */
function Rise({ on, i, children, className }: { on: boolean; i: number; children: ReactNode; className?: string }) {
  return (
    <motion.div
      className={className}
      initial={{ opacity: 0, y: 28, scale: 0.985, filter: 'blur(10px)' }}
      // filter is cleared at the end: a filtered ancestor would stop the glass from blurring what is behind it
      animate={on ? { opacity: 1, y: 0, scale: 1, filter: 'blur(0px)', transitionEnd: { filter: 'none', transform: 'none' } } : undefined}
      transition={{ delay: 0.35 + i * 0.09, duration: 0.8, ease: [0.22, 1, 0.36, 1] }}
    >
      {children}
    </motion.div>
  );
}

export default function App() {
  const [threshold, setThreshold] = useState(loadThreshold);
  const [tab, setTab] = useState('memory');
  const [phase, setPhase] = useState<Phase>('welcome');
  const [origin, setOrigin] = useState<RevealOrigin | null>(null);
  const still = useReducedMotion();
  const stage = useRef<HTMLDivElement>(null);
  const call = useVoiceCall(threshold);
  const setup = call.config?.setup_required === true;

  useEffect(() => {
    try {
      localStorage.setItem('bargeThreshold', String(threshold));
    } catch {
      /* ignore */
    }
  }, [threshold]);

  const enter = (o: RevealOrigin) => {
    setOrigin(o);
    setPhase('revealing');
  };

  const toggle = () => (call.live ? call.end() : void call.start());
  const shown = phase !== 'welcome';

  // The app is revealed by a circle growing from the Start button's centre, a beat after the
  // button's own lime disc starts to flood the screen. After that it is an ordinary page.
  const clip =
    phase === 'ready' || still
      ? undefined
      : origin
        ? { clipPath: [`circle(0px at ${origin.x}px ${origin.y}px)`, `circle(${origin.r + 2}px at ${origin.x}px ${origin.y}px)`] }
        : undefined;

  return (
    <MotionConfig reducedMotion="user">
      <AnimatePresence>{phase !== 'ready' && <Welcome key="welcome" leaving={phase === 'revealing'} onStart={enter} />}</AnimatePresence>

      <motion.div
        ref={stage}
        className={cn('relative min-h-screen', phase !== 'ready' && 'fixed inset-0 z-50 overflow-hidden')}
        style={
          phase === 'welcome'
            ? { clipPath: 'circle(0px at 50% 50%)', visibility: 'hidden' }
            : phase === 'revealing' && origin && !still
              ? { clipPath: `circle(0px at ${origin.x}px ${origin.y}px)` }
              : undefined
        }
        animate={phase === 'revealing' ? (still ? { opacity: [0, 1] } : clip) : undefined}
        transition={{ delay: still ? 0 : 0.18, duration: still ? 0.3 : 0.9, ease: REVEAL_EASE }}
        onAnimationComplete={() => {
          if (phase !== 'revealing') return;
          // From here on it is a normal scrolling page: drop the clip entirely.
          if (stage.current) stage.current.style.clipPath = 'none';
          setPhase('ready');
        }}
      >
        <Backdrop />
        <div className="mx-auto flex min-h-screen max-w-6xl flex-col px-5 pb-10 sm:px-8">
          <Rise on={shown} i={0}>
            <Header config={call.config} />
          </Rise>

          <main className="grid flex-1 gap-6 lg:grid-cols-[minmax(0,1fr)_400px]">
            <section className="flex flex-col gap-6">
              <Rise on={shown} i={1}>
                <div className="glass rounded-[32px] p-6 sm:p-8">
                  <p className="text-xs font-bold tracking-[0.14em] text-zinc-500 uppercase">Voice assistant</p>
                  <h1 className="mt-2 text-3xl leading-tight font-bold tracking-tight text-balance sm:text-4xl">
                    Just talk. It listens, thinks and answers.
                  </h1>
                  <p className="mt-2 max-w-xl text-[15px] leading-relaxed text-zinc-600">
                    Press Start call and speak naturally. Ask anything, tell it things to remember, and cut in whenever
                    you like. What it remembers shows in the Memory tab.
                  </p>

                  {setup && <SetupCard message={call.config?.setup_message ?? ''} />}

                  <div className="mt-6 flex flex-col items-center gap-1">
                    <AI_Voice
                      active={call.live}
                      onToggle={toggle}
                      level={call.live ? call.level : undefined}
                      caption={
                        call.live
                          ? call.statusText
                          : setup
                            ? 'Finish the setup to start'
                            : call.state === 'idle'
                              ? 'Press Start call, then speak'
                              : call.statusText
                      }
                      buttonLabel={call.live ? 'End call' : 'Start call'}
                      disabled={call.state === 'connecting' || setup}
                      className="py-2"
                    />
                    <StepIndicator steps={STEPS} current={STEP_INDEX[call.state] ?? null} className="max-w-md" />
                    <div className="mt-4 flex items-center gap-3">
                      <ShimmerButton
                        onClick={toggle}
                        disabled={call.state === 'connecting' || setup}
                        className={cn(
                          'min-w-40 rounded-full font-bold shadow-[0_10px_30px_-10px_rgba(150,190,20,0.8)] transition-[background-color,color,box-shadow,transform] duration-300 active:scale-[0.97] disabled:opacity-50 disabled:shadow-none',
                          call.live && 'bg-ink text-paper shadow-[0_10px_30px_-12px_rgba(31,43,34,0.6)]',
                        )}
                      >
                        <AnimatePresence mode="popLayout" initial={false}>
                          <motion.span
                            key={call.state === 'connecting' ? 'c' : call.live ? 'e' : 's'}
                            className="inline-block"
                            initial={{ opacity: 0, y: 8, filter: 'blur(4px)' }}
                            animate={{ opacity: 1, y: 0, filter: 'blur(0px)' }}
                            exit={{ opacity: 0, y: -8, filter: 'blur(4px)' }}
                            transition={{ duration: 0.25 }}
                          >
                            {call.state === 'connecting' ? 'Connecting…' : call.live ? 'End call' : 'Start call'}
                          </motion.span>
                        </AnimatePresence>
                      </ShimmerButton>
                    </div>
                  </div>

                  <AnimatePresence>
                    {call.error && (
                      <motion.div
                        role="alert"
                        initial={{ opacity: 0, y: -6, filter: 'blur(4px)' }}
                        animate={{ opacity: 1, y: 0, filter: 'blur(0px)' }}
                        exit={{ opacity: 0, y: -6, filter: 'blur(4px)' }}
                        className="glass-soft mt-6 flex items-start justify-between gap-4 rounded-2xl px-4 py-3 text-sm"
                      >
                        <span>
                          <strong className="font-bold">Heads up. </strong>
                          {call.error}
                        </span>
                        <button className="shrink-0 font-bold underline underline-offset-2" onClick={() => call.setError(null)}>
                          Dismiss
                        </button>
                      </motion.div>
                    )}
                  </AnimatePresence>
                </div>
              </Rise>

              <Rise on={shown} i={2}>
                <Captions lines={call.lines} sessionId={call.sessionId} ended={call.state === 'ended'} />
              </Rise>
            </section>

            <Rise on={shown} i={2} className="flex flex-col gap-4">
              <div className="flex justify-center">
                <ContinuousTabs tabs={TABS} defaultActiveId="memory" onChange={setTab} />
              </div>
              <motion.div layout className="glass overflow-hidden rounded-[28px] p-5" transition={{ type: 'spring', bounce: 0, duration: 0.5 }}>
                <AnimatePresence mode="wait" initial={false}>
                  <motion.div
                    key={tab}
                    initial={{ opacity: 0, x: 14, filter: 'blur(6px)' }}
                    animate={{ opacity: 1, x: 0, filter: 'blur(0px)' }}
                    exit={{ opacity: 0, x: -14, filter: 'blur(6px)' }}
                    transition={{ duration: 0.28, ease: [0.22, 1, 0.36, 1] }}
                  >
                    {tab === 'memory' && (
                      <MemoryPanel memory={call.memory} status={call.memoryStatus} onClear={call.clearMemory} />
                    )}
                    {tab === 'latency' && <LatencyPanel metrics={call.metrics} />}
                    {tab === 'tools' && <ToolsPanel tools={call.tools} />}
                    {tab === 'tuning' && (
                      <TuningPanel threshold={threshold} onChange={setThreshold} silenceMs={call.config?.vad_silence_ms} />
                    )}
                  </motion.div>
                </AnimatePresence>
              </motion.div>
            </Rise>
          </main>

          <footer className="mt-10 text-xs text-zinc-500">
            Voice-Bot · UI components adapted from Kokonut UI and Watermelon UI (MIT).
          </footer>
        </div>
      </motion.div>
    </MotionConfig>
  );
}

function SetupCard({ message }: { message: string }) {
  const code = (t: string) => <code className="rounded bg-mist px-1">{t}</code>;
  return (
    <div className="glass-soft mt-5 rounded-2xl p-4 text-sm leading-relaxed">
      <p className="font-bold">Almost ready: finish the setup</p>
      <ol className="mt-2 list-decimal space-y-1 pl-5 text-zinc-600">
        <li>
          Deepgram key (hears and speaks): sign up at{' '}
          <a className="font-bold text-ink underline" href="https://console.deepgram.com" target="_blank" rel="noopener">
            console.deepgram.com
          </a>
          , create an API key, and put it in {code('.env')} as {code('DEEPGRAM_API_KEY=…')}.
        </li>
        <li>
          Local brain, no key: install{' '}
          <a className="font-bold text-ink underline" href="https://ollama.com/download" target="_blank" rel="noopener">
            Ollama
          </a>
          , then run {code('ollama pull qwen2.5:3b')} in a terminal.
        </li>
        <li>Restart the server ({code('Ctrl+C')}, then {code('npm start')}) and reload this page.</li>
      </ol>
      {message && <pre className="mt-3 overflow-x-auto rounded-xl bg-ink/90 p-3 text-[11.5px] whitespace-pre-wrap text-paper/80">{message}</pre>}
    </div>
  );
}

// ------------------------------------------------------------------ header

function Header({ config }: { config: ReturnType<typeof useVoiceCall>['config'] }) {
  return (
    <header className="flex flex-wrap items-center justify-between gap-3 py-6">
      <div className="flex items-center gap-2.5">
        <span className="grid size-8 place-items-center rounded-full bg-ink">
          <span className="h-3.5 w-1.5 rounded-full bg-zest" />
        </span>
        <span className="text-lg font-bold tracking-tight">Voice-Bot</span>
      </div>
      <div className="flex flex-wrap items-center gap-2 text-xs">
        {config?.mock && (
          <span className="rounded-full bg-ink px-3 py-1 font-bold text-zest">Mock mode · no API keys</span>
        )}
        {config &&
          (['stt', 'llm', 'tts'] as const).map((k) => (
            <span key={k} className="glass-soft rounded-full px-3 py-1">
              <span className="font-bold uppercase">{k}</span> <span className="text-zinc-500">{config.providers[k]}</span>
            </span>
          ))}
      </div>
    </header>
  );
}

// ------------------------------------------------------------------ captions

function Captions({ lines, sessionId, ended }: { lines: CaptionLine[]; sessionId: string | null; ended: boolean }) {
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    box.current?.scrollTo({ top: box.current.scrollHeight, behavior: 'smooth' });
  }, [lines]);

  return (
    <div className="glass rounded-[28px] p-5">
      <div className="mb-3 flex items-center justify-between">
        <h2 className="text-sm font-bold">Live captions</h2>
        {sessionId && (
          <a
            className="text-xs text-zinc-500 underline underline-offset-2 hover:text-ink"
            href={`/sessions/${sessionId}`}
            target="_blank"
            rel="noopener"
          >
            {ended ? 'Saved transcript (JSON)' : `Session ${sessionId.slice(0, 8)}`}
          </a>
        )}
      </div>
      <div ref={box} className="flex max-h-[340px] min-h-40 flex-col gap-2 overflow-y-auto pr-1" aria-live="polite">
        {lines.length === 0 && (
          <p className="m-auto text-sm text-zinc-400">What you say and what the agent replies appears here.</p>
        )}
        <AnimatePresence initial={false}>
          {lines.map((l) => (
            <motion.div
              key={l.id}
              layout="position"
              initial={{ opacity: 0, y: 8, filter: 'blur(3px)' }}
              animate={{ opacity: 1, y: 0, filter: 'blur(0px)' }}
              transition={{ type: 'spring', bounce: 0, duration: 0.35 }}
              className={cn(
                'max-w-[85%] rounded-2xl px-3.5 py-2 text-[14.5px] leading-snug',
                l.role === 'user'
                  ? 'self-end rounded-br-md bg-ink text-paper'
                  : 'self-start rounded-bl-md bg-mist text-ink',
                l.partial && 'opacity-60',
                l.interrupted && 'text-zinc-600',
              )}
            >
              {joinSpokenDigits(l.text) || '…'}
              {l.interrupted && (
                <span className="ml-2 rounded-full border border-ink/20 px-1.5 py-px text-[10.5px] font-bold text-zinc-500">cut off</span>
              )}
            </motion.div>
          ))}
        </AnimatePresence>
      </div>
    </div>
  );
}

// ------------------------------------------------------------------ memory

function timeAgo(iso: string | null): string {
  if (!iso) return 'nothing saved yet';
  const sec = Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 1000));
  if (sec < 60) return 'updated just now';
  if (sec < 3600) return `updated ${Math.round(sec / 60)} min ago`;
  if (sec < 86400) return `updated ${Math.round(sec / 3600)} h ago`;
  return `updated ${new Date(iso).toLocaleDateString()}`;
}

function MemoryPanel({
  memory,
  status,
  onClear,
}: {
  memory: ReturnType<typeof useVoiceCall>['memory'];
  status: ReturnType<typeof useVoiceCall>['memoryStatus'];
  onClear: () => Promise<void>;
}) {
  const [confirm, setConfirm] = useState(false);
  useEffect(() => {
    if (!confirm) return;
    const t = setTimeout(() => setConfirm(false), 3000);
    return () => clearTimeout(t);
  }, [confirm]);

  const empty = !memory || (!memory.summary && memory.keywords.length === 0 && memory.facts.length === 0);

  return (
    <div>
      <div className="flex items-start justify-between gap-3">
        <PanelTitle title="What it remembers" hint={status === 'updating' ? 'Updating after your last turn…' : timeAgo(memory?.updated_at ?? null)} />
        <AnimatePresence>
          {status === 'updating' && (
            <motion.span
              aria-hidden
              className="mt-1 size-2.5 shrink-0 rounded-full bg-zest-deep"
              initial={{ opacity: 0, scale: 0.5 }}
              animate={{ opacity: [0.4, 1, 0.4], scale: 1 }}
              exit={{ opacity: 0, scale: 0.5 }}
              transition={{ opacity: { repeat: Infinity, duration: 1.2 } }}
            />
          )}
        </AnimatePresence>
      </div>

      {empty ? (
        <p className="mt-4 text-sm leading-relaxed text-zinc-500">
          Nothing yet. Start a call and tell it something, for example "Remember that my exam is on Friday." A summary,
          keywords and the facts you give appear here after each turn, and they are kept for your next call.
        </p>
      ) : (
        <div className="mt-4 flex flex-col gap-4">
          {memory!.summary && (
            <motion.p
              key={memory!.summary}
              initial={{ opacity: 0, y: 6 }}
              animate={{ opacity: 1, y: 0 }}
              className="glass-soft rounded-2xl px-3.5 py-3 text-[14px] leading-relaxed"
            >
              {memory!.summary}
            </motion.p>
          )}

          {memory!.keywords.length > 0 && (
            <div>
              <div className="mb-1.5 text-[11px] font-bold text-zinc-500 uppercase">Keywords</div>
              <div className="flex flex-wrap gap-1.5">
                <AnimatePresence initial={false}>
                  {memory!.keywords.map((k) => (
                    <motion.span
                      key={k}
                      layout
                      initial={{ opacity: 0, scale: 0.8 }}
                      animate={{ opacity: 1, scale: 1 }}
                      exit={{ opacity: 0, scale: 0.8 }}
                      className="rounded-full border border-ink/15 bg-white/60 px-2.5 py-1 text-xs font-bold"
                    >
                      {k}
                    </motion.span>
                  ))}
                </AnimatePresence>
              </div>
            </div>
          )}

          {memory!.facts.length > 0 && (
            <div>
              <div className="mb-1.5 text-[11px] font-bold text-zinc-500 uppercase">Facts you told it</div>
              <ul className="flex max-h-56 flex-col gap-1.5 overflow-y-auto pr-1">
                <AnimatePresence initial={false}>
                  {memory!.facts.map((f) => (
                    <motion.li
                      key={f}
                      layout
                      initial={{ opacity: 0, x: 10 }}
                      animate={{ opacity: 1, x: 0 }}
                      exit={{ opacity: 0, x: -10 }}
                      className="flex gap-2 text-[13.5px] leading-snug"
                    >
                      <span aria-hidden className="mt-[7px] size-1.5 shrink-0 rounded-full bg-zest-deep" />
                      {f}
                    </motion.li>
                  ))}
                </AnimatePresence>
              </ul>
            </div>
          )}

          <div className="flex items-center justify-between border-t border-ink/10 pt-3 text-xs text-zinc-500">
            <span>
              From {memory!.exchanges} exchange{memory!.exchanges === 1 ? '' : 's'}
            </span>
            <button
              className={cn(
                'rounded-full px-3 py-1 font-bold transition-colors',
                confirm ? 'bg-ink text-paper' : 'text-ink underline underline-offset-2 hover:bg-white/60',
              )}
              onClick={() => (confirm ? void onClear().then(() => setConfirm(false)) : setConfirm(true))}
            >
              {confirm ? 'Tap again to forget everything' : 'Clear memory'}
            </button>
          </div>
        </div>
      )}
      {status === 'failed' && (
        <p className="mt-3 text-xs text-zinc-500">The last memory update did not work; it will retry after your next turn.</p>
      )}
    </div>
  );
}

// ------------------------------------------------------------------ latency

function percentile(values: number[], p: number): number | null {
  if (values.length === 0) return null;
  const s = [...values].sort((a, b) => a - b);
  const i = (s.length - 1) * p;
  const lo = Math.floor(i);
  const hi = Math.ceil(i);
  return Math.round(s[lo] + (s[hi] - s[lo]) * (i - lo));
}

function LatencyPanel({ metrics }: { metrics: TurnMetrics[] }) {
  const totals = metrics.map((m) => m.total_ms).filter((v): v is number => typeof v === 'number');
  const p50 = percentile(totals, 0.5);
  const p90 = percentile(totals, 0.9);
  const ms = (v?: number | null) => (v == null ? '–' : Math.round(v));

  return (
    <div>
      <PanelTitle title="Latency per turn" hint="End of your speech → first agent audio" />
      <div className="mt-3 grid grid-cols-3 gap-2">
        <Stat label="Median (p50)" value={p50} good={p50 != null && p50 <= BUDGET_MS} />
        <Stat label="p90" value={p90} />
        <Stat label="Turns" value={totals.length} unit="" />
      </div>
      <div className="mt-2 h-1.5 overflow-hidden rounded-full bg-mist" aria-hidden>
        <motion.div
          className={cn('h-full rounded-full', p50 != null && p50 > BUDGET_MS ? 'bg-ink' : 'bg-zest')}
          animate={{ width: `${Math.min(100, ((p50 ?? 0) / BUDGET_MS) * 100)}%` }}
          transition={{ type: 'spring', bounce: 0, duration: 0.6 }}
        />
      </div>
      <p className="mt-1 text-[11px] text-zinc-500">Budget: median ≤ {BUDGET_MS} ms over 20 turns</p>

      <div className="mt-4 max-h-64 overflow-auto">
        <table className="w-full text-left text-xs tabular-nums">
          <thead className="text-zinc-500">
            <tr>
              <th className="py-1 font-bold">Turn</th>
              <th className="font-bold" title="Voice activity detection: silence confirmed">VAD</th>
              <th className="font-bold" title="Speech-to-text final transcript">STT</th>
              <th className="font-bold" title="Language model first token">LLM</th>
              <th className="font-bold" title="Text-to-speech first audio">TTS</th>
              <th className="font-bold">Total</th>
            </tr>
          </thead>
          <tbody>
            {metrics.length === 0 && (
              <tr>
                <td colSpan={6} className="py-3 text-zinc-400">
                  Metrics appear after each turn.
                </td>
              </tr>
            )}
            {metrics.map((m) => (
              <tr key={m.turn_id} className="border-t border-zinc-100">
                <td className="py-1.5">
                  {m.turn_id}
                  {m.had_tool && <span className="ml-1 text-zinc-400">tool</span>}
                </td>
                <td>{ms(m.vad_end_ms)}</td>
                <td>{ms(m.stt_final_ms)}</td>
                <td>{ms(m.llm_first_token_ms)}</td>
                <td>{ms(m.tts_first_audio_ms)}</td>
                <td className={cn('font-bold', m.total_ms != null && m.total_ms > BUDGET_MS && 'underline decoration-2')}>
                  {ms(m.total_ms)}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function Stat({ label, value, unit = 'ms', good }: { label: string; value: number | null; unit?: string; good?: boolean }) {
  return (
    <div className={cn('glass-soft rounded-2xl px-3 py-2', good && 'border-zest-deep/40 bg-zest/30')}>
      <div className="text-[11px] text-zinc-500">{label}</div>
      <div className="text-lg font-bold tabular-nums">
        {value ?? '–'}
        {value != null && unit && <span className="ml-0.5 text-xs font-normal text-zinc-500">{unit}</span>}
      </div>
    </div>
  );
}

// ------------------------------------------------------------------ tools

function summarizeResult(t: ToolCallEvent): string | undefined {
  if (t.state !== 'done' || !t.result) return undefined;
  const r = t.result as Record<string, any>;
  if (typeof r.local === 'string') return r.local;
  return t.ms != null ? `${t.ms} ms` : 'done';
}

/** The agent says long numbers digit by digit for the voice ("1 5 8 8 9 9"); captions show them joined. */
const joinSpokenDigits = (text: string) => text.replace(/(?<=\b\d) (?=\d\b)/g, '');

function ToolsPanel({ tools }: { tools: ToolCallEvent[] }) {
  const byTurn = useMemo(() => {
    const m = new Map<string, ToolCallEvent[]>();
    for (const t of tools) m.set(t.turn_id, [...(m.get(t.turn_id) ?? []), t]);
    return [...m.entries()].reverse();
  }, [tools]);

  return (
    <div>
      <PanelTitle title="Tool calls" hint="What the agent used, live" />
      {byTurn.length === 0 && <p className="mt-3 text-sm text-zinc-400">Ask "What time is it?" and the tool call shows here.</p>}
      <div className="mt-3 flex flex-col gap-5">
        {byTurn.map(([turn, calls]) => (
          <div key={turn}>
            <div className="mb-1 text-[11px] font-bold text-zinc-500 uppercase">Turn {turn}</div>
            <AIToolCalls
              calls={calls.map(
                (t): ToolCallItem => ({
                  id: t.id,
                  tool: t.name,
                  running: t.name === 'get_current_time' ? 'Checking the time' : `Using ${t.name.replace(/_/g, ' ')}`,
                  done: t.name === 'get_current_time' ? 'Checked the time' : `Used ${t.name.replace(/_/g, ' ')}`,
                  detail: Object.keys(t.input ?? {}).length ? Object.values(t.input).map(String).join(', ') : undefined,
                  result: summarizeResult(t),
                  error: t.error,
                  state: t.state === 'running' ? 'input-available' : t.state === 'done' ? 'output-available' : 'output-error',
                }),
              )}
            />
          </div>
        ))}
      </div>
    </div>
  );
}

// ------------------------------------------------------------------ tuning

function TuningPanel({ threshold, onChange, silenceMs }: { threshold: number; onChange: (v: number) => void; silenceMs?: number }) {
  return (
    <div>
      <PanelTitle title="Barge-in sensitivity" hint="How loud you must speak to cut the agent off" />
      <LiquidSlider
        className="mx-auto mt-3 border-white/70 bg-white/55 backdrop-blur-md"
        label="Interrupt threshold (mic RMS)"
        value={Math.round(threshold * 1000)}
        onValueChange={(v) => onChange(v / 1000)}
        min={5}
        max={100}
        step={1}
        unit=""
        formatValue={(v) => (v / 1000).toFixed(3)}
      />
      <p className="mt-3 text-xs leading-relaxed text-zinc-500">
        Lower = easier to interrupt (more false triggers in a noisy room). Higher = you must speak up. The agent
        must hear about 100 ms above this level before it stops.
        {silenceMs != null && ` End of turn is detected after ${silenceMs} ms of silence.`}
      </p>
    </div>
  );
}

function PanelTitle({ title, hint }: { title: string; hint: string }) {
  return (
    <div>
      <h2 className="text-sm font-bold">{title}</h2>
      <p className="text-xs text-zinc-500">{hint}</p>
    </div>
  );
}
