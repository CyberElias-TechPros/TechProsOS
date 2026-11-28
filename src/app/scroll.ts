/**
 * Smooth scrolling, loaded on demand.
 *
 * `useLenis` used to live in `motion.tsx`, which `main.tsx` imports at the root. Because `motion.tsx`
 * statically imported `lenis`, `gsap` and `gsap/ScrollTrigger`, all three landed in the **initial**
 * JS graph (~61 KB gzip of the `anim` chunk) to power an effect that most sessions never need —
 * and which is skipped entirely under `prefers-reduced-motion`.
 *
 * They are now imported inside the effect, so the bundler emits them as a deferred chunk that is
 * fetched only when a visitor opts into motion. The hook's contract is unchanged.
 */
import { useEffect } from 'react';

export function useLenis() {
  useEffect(() => {
    if (typeof window === 'undefined') return;
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;

    let cancelled = false;
    let teardown: (() => void) | undefined;

    void (async () => {
      try {
        const [{ default: Lenis }, { gsap }, { ScrollTrigger }] = await Promise.all([
          import('lenis'),
          import('gsap'),
          import('gsap/ScrollTrigger'),
        ]);
        // The effect may have been cleaned up while the chunk was in flight.
        if (cancelled) return;

        gsap.registerPlugin(ScrollTrigger);
        const lenis = new Lenis({ lerp: 0.11, wheelMultiplier: 0.95, touchMultiplier: 1.2 });
        const loop = (time: number) => lenis.raf(time * 1000);
        gsap.ticker.add(loop);
        gsap.ticker.lagSmoothing(0);
        lenis.on('scroll', ScrollTrigger.update);

        teardown = () => { gsap.ticker.remove(loop); lenis.destroy(); };
      } catch {
        // Progressive enhancement only: native scrolling remains fully usable.
      }
    })();

    return () => { cancelled = true; teardown?.(); };
  }, []);
}
