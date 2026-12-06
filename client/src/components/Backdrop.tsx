import { motion, useReducedMotion } from 'motion/react';

/**
 * The colour field behind the glass. Glass only reads as glass when something soft moves behind
 * it, so four large, heavily blurred blobs drift on slow, offset loops (20-34 s). Low saturation
 * keeps it calm; it never competes with the content.
 */
const BLOBS = [
  { color: 'rgb(198 241 53 / 0.38)', size: 620, x: ['-10%', '8%', '-4%'], y: ['-12%', '6%', '-8%'], left: '-8%', top: '-10%', dur: 26 },
  { color: 'rgb(122 196 160 / 0.30)', size: 560, x: ['0%', '-10%', '6%'], y: ['0%', '12%', '-4%'], left: '62%', top: '-6%', dur: 31 },
  { color: 'rgb(47 93 70 / 0.16)', size: 700, x: ['0%', '8%', '-6%'], y: ['0%', '-8%', '6%'], left: '30%', top: '45%', dur: 34 },
  { color: 'rgb(230 248 160 / 0.40)', size: 480, x: ['0%', '-6%', '10%'], y: ['0%', '10%', '-6%'], left: '-6%', top: '62%', dur: 22 },
];

export function Backdrop() {
  const still = useReducedMotion();
  return (
    <div aria-hidden className="pointer-events-none fixed inset-0 -z-10 overflow-hidden bg-paper">
      {BLOBS.map((b, i) => (
        <motion.div
          key={i}
          className="absolute rounded-full"
          // a radial gradient instead of filter: blur() - same softness, a fraction of the GPU cost
          style={{ width: b.size, height: b.size, left: b.left, top: b.top, background: `radial-gradient(circle, ${b.color} 0%, transparent 68%)` }}
          animate={still ? undefined : { x: b.x, y: b.y }}
          transition={{ duration: b.dur, repeat: Infinity, repeatType: 'mirror', ease: 'easeInOut' }}
        />
      ))}
      {/* fine grain so large blurred areas do not band */}
      <div
        className="absolute inset-0 opacity-[0.035] mix-blend-multiply"
        style={{
          backgroundImage:
            "url(\"data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='160' height='160'%3E%3Cfilter id='n'%3E%3CfeTurbulence type='fractalNoise' baseFrequency='0.9' numOctaves='2'/%3E%3C/filter%3E%3Crect width='100%25' height='100%25' filter='url(%23n)'/%3E%3C/svg%3E\")",
        }}
      />
    </div>
  );
}
