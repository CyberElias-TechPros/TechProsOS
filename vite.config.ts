/// <reference types="vitest/config" />
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  server: {
    // Arena/e2b preview proxies a generated host; permissive allowlist keeps previews working.
    allowedHosts: true,
    host: '0.0.0.0',
    proxy: {
      /**
       * `changeOrigin` is deliberately off: the API derives the request origin from the Host
       * header to run its same-origin / CSRF check. Rewriting Host to `127.0.0.1:8787` made every
       * state-changing call from a proxied preview fail with ORIGIN_REJECTED (sign-in included),
       * because the browser's Origin could never match the rewritten host. Preserving the real
       * Host keeps that check meaningful instead of disabling it.
       */
      '/api': {
        target: 'http://127.0.0.1:8787',
        changeOrigin: false,
        configure: proxy => proxy.on('proxyReq', (proxyReq, req) => {
          // Preserve the browser-facing protocol so the API reconstructs the exact origin.
          const proto = req.headers['x-forwarded-proto']
            ?? ((req.socket as { encrypted?: boolean }).encrypted ? 'https' : 'http');
          proxyReq.setHeader('x-forwarded-proto', String(proto));
          if (req.headers.host) proxyReq.setHeader('host', req.headers.host);
        }),
      },
    },
  },
  test: {
    environment: 'jsdom',
    globals: false,
    include: ['tests/**/*.test.{ts,tsx}'],
    setupFiles: ['tests/setup.ts'],
  },
  build: {
    target: 'es2021',
    sourcemap: false,
    chunkSizeWarningLimit: 700,
    rollupOptions: {
      output: {
        /**
         * Only genuinely-initial, genuinely-shared libraries are pinned here.
         *
         * Charts (recharts + d3) and animation (gsap/lenis/ogl) used to be pinned as `charts` and
         * `anim`. Because a manual chunk is populated by *name* rather than by reachability, a tiny
         * shared helper Rollup placed in those buckets (the modulepreload polyfill, the
         * class-fields helper) made the entry statically import the bucket — so the browser
         * modulepreloaded 111 KB of recharts and 61 KB of gsap before first paint, for pages the
         * visitor had not opened. Letting Rollup place those libraries naturally keeps them behind
         * the lazy route boundary that actually imports them. The budget gate
         * (`scripts/check-bundle-budget.mjs`) measures the result from dist/index.html.
         */
      },
    },
  },
});
