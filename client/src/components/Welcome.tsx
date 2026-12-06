import { motion, useReducedMotion } from 'motion/react';
import { useRef } from 'react';
import { ArrowRight } from 'lucide-react';

export interface RevealOrigin {
  x: number;
  y: number;
  /** Radius that covers the whole viewport from (x, y). */
  r: number;
}

const EASE = [0.7, 0, 0.2, 1] as const; // slow start, decisive middle, soft landing
const WORDS = ['Welcome', 'to', 'Voice-Bot'];
const POINTS = [
  'Talk naturally. It listens, thinks and answers out loud.',
  'Cut in any time. It stops and listens to you.',
  'Remembers what you tell it, call after call.',
];

/**
 * Full-screen welcome. Pressing Start turns the lime button itself into the transition: the disc
 * swells until it floods the screen, and the app is revealed from the same point a beat later
 * (App.tsx clips the app with a growing circle centred on this button). One motion, one origin.
 */
export function Welcome({ leaving, onStart }: { leaving: boolean; onStart: (o: RevealOrigin) => void }) {
  const btn = useRef<HTMLButtonElement>(null);
  const still = useReducedMotion();

  const start = () => {
    const b = btn.current?.getBoundingClientRect();
    const x = b ? b.left + b.width / 2 : window.innerWidth / 2;
    const y = b ? b.top + b.height / 2 : window.innerHeight / 2;
    const r = Math.hypot(Math.max(x, window.innerWidth - x), Math.max(y, window.innerHeight - y));
    onStart({ x, y, r });
  };

  // Disc radius is 64 px; this scale makes it cover the farthest corner.
  const floodScale = (Math.hypot(window.innerWidth, window.innerHeight) / 64) * 1.05;

  return (
    <motion.div
      className="fixed inset-0 z-40 flex items-center justify-center overflow-hidden bg-ink text-paper"
      exit={{ opacity: 0, transition: { duration: 0.2 } }}
    >
      {/* soft light drifting behind the glass card */}
      <motion.div
        aria-hidden
        className="absolute h-[640px] w-[640px] rounded-full"
        style={{ background: 'radial-gradient(circle, rgb(198 241 53 / 0.22) 0%, transparent 68%)', left: '8%', top: '-12%' }}
        animate={still ? undefined : { x: [0, 80, -20], y: [0, 40, 90] }}
        transition={{ duration: 18, repeat: Infinity, repeatType: 'mirror', ease: 'easeInOut' }}
      />
      <motion.div
        aria-hidden
        className="absolute h-[560px] w-[560px] rounded-full"
        style={{ background: 'radial-gradient(circle, rgb(122 196 160 / 0.2) 0%, transparent 68%)', right: '4%', bottom: '-14%' }}
        animate={still ? undefined : { x: [0, -70, 20], y: [0, -50, -10] }}
        transition={{ duration: 22, repeat: Infinity, repeatType: 'mirror', ease: 'easeInOut' }}
      />

      <div className="relative mx-5 flex w-full max-w-2xl flex-col items-center">
      <motion.div
        className="glass-dark relative flex w-full flex-col items-center rounded-[36px] px-8 pt-16 pb-24 text-center sm:px-14"
        initial={{ opacity: 0, y: 24, scale: 0.98, filter: 'blur(10px)' }}
        animate={
          leaving
            ? { opacity: 0, y: -12, scale: 1.02, filter: 'blur(8px)', transition: { duration: 0.45, ease: EASE } }
            : {
                opacity: 1,
                y: 0,
                scale: 1,
                filter: 'blur(0px)',
                transitionEnd: { filter: 'none' }, // let the glass blur what is behind it
                transition: { duration: 0.9, ease: [0.22, 1, 0.36, 1] },
              }
        }
      >

        <h1 className="text-[44px] leading-[1.05] font-bold tracking-tight text-balance sm:text-6xl">
          {WORDS.map((w, i) => (
            <motion.span
              key={w}
              className={i === WORDS.length - 1 ? 'inline-block text-zest' : 'inline-block'}
              initial={{ opacity: 0, y: 18, filter: 'blur(8px)' }}
              animate={{ opacity: 1, y: 0, filter: 'blur(0px)' }}
              transition={{ delay: 0.3 + i * 0.09, duration: 0.7, ease: [0.22, 1, 0.36, 1] }}
            >
              {w}
              {i < WORDS.length - 1 ? ' ' : ''}
            </motion.span>
          ))}
        </h1>

        <ul className="mt-7 flex flex-col gap-2.5 text-left">
          {POINTS.map((p, i) => (
            <motion.li
              key={p}
              className="flex items-start gap-3 text-[15px] leading-snug text-paper/75"
              initial={{ opacity: 0, x: -10, filter: 'blur(4px)' }}
              animate={{ opacity: 1, x: 0, filter: 'blur(0px)', transitionEnd: { filter: 'none' } }}
              transition={{ delay: 0.7 + i * 0.1, duration: 0.6, ease: [0.22, 1, 0.36, 1] }}
            >
              <span aria-hidden className="mt-[7px] size-1.5 shrink-0 rounded-full bg-zest" />
              {p}
            </motion.li>
          ))}
        </ul>

      </motion.div>

      {/* The Start button overlaps the card's lower edge; it is a sibling of the card (not a child)
          so the card can fade away while the button's disc floods the screen. */}
        <div className="relative z-10 -mt-16 flex flex-col items-center">
          {!leaving &&
            [0, 1].map((i) => (
              <motion.span
                key={i}
                aria-hidden
                className="absolute top-0 h-32 w-32 rounded-full border border-zest/50"
                initial={{ scale: 1, opacity: 0.6 }}
                animate={still ? { opacity: 0 } : { scale: 1.7, opacity: 0 }}
                transition={{ duration: 2.4, repeat: Infinity, delay: 1.2 + i * 1.2, ease: 'easeOut' }}
              />
            ))}
          <motion.button
            ref={btn}
            type="button"
            onClick={start}
            disabled={leaving}
            aria-label="Start Voice-Bot"
            className="relative h-32 w-32 rounded-full text-ink outline-none focus-visible:ring-4 focus-visible:ring-zest/40"
            initial={{ opacity: 0, scale: 0.6 }}
            animate={{ opacity: 1, scale: 1, transition: { delay: 0.9, type: 'spring', bounce: 0.35, duration: 0.8 } }}
            whileHover={leaving ? undefined : { scale: 1.05 }}
            whileTap={leaving ? undefined : { scale: 0.96 }}
          >
            {/* the disc that becomes the transition */}
            <motion.span
              aria-hidden
              className="absolute inset-0 rounded-full bg-zest shadow-[0_18px_50px_-10px_rgba(198,241,53,0.55)]"
              animate={leaving ? { scale: still ? 1 : floodScale } : { scale: 1 }}
              transition={{ duration: 0.95, ease: EASE }}
            />
            <motion.span
              className="relative flex items-center justify-center gap-1.5 text-lg font-bold"
              animate={leaving ? { opacity: 0, scale: 0.8 } : { opacity: 1, scale: 1 }}
              transition={{ duration: 0.2 }}
            >
              Start <ArrowRight className="size-5" aria-hidden />
            </motion.span>
          </motion.button>
        </div>
      </div>
    </motion.div>
  );
}
