/** Motion plumbing: reveal primitives. Smooth scroll lives in `scroll.ts` (deferred, see there). */
import { motion } from 'framer-motion';
import type { ReactNode } from 'react';

/** Re-exported so the root keeps a single import site; the hook itself is now lazy. */
export { useLenis } from './scroll';

/** Scroll-into-view rise reveal — the workhorse across marketing + workspace cards. */
export function Reveal({ children, delay = 0, y = 22, className, as = 'div' }: {
  children: ReactNode; delay?: number; y?: number; className?: string; as?: 'div' | 'section';
}) {
  const Tag = motion[as] as typeof motion.div;
  return (
    <Tag
      className={className}
      initial={{ opacity: 0, y }}
      whileInView={{ opacity: 1, y: 0 }}
      viewport={{ once: true, margin: '-40px' }}
      transition={{ duration: 0.55, delay, ease: [0.22, 1, 0.36, 1] }}
      style={{ willChange: 'transform, opacity' }}
    >
      {children}
    </Tag>
  );
}

/** Container that staggers its <Reveal> children automatically. */
export function StaggerGroup({ children, step = 0.07, className }: { children: ReactNode[]; step?: number; className?: string }) {
  return (
    <div className={className}>
      {children.map((c, i) => <Reveal key={i} delay={i * step}>{c}</Reveal>)}
    </div>
  );
}
