/**
 * Local live-mode API on the embedded PostgreSQL engine (PGlite), no external database needed.
 *
 * `server/dev.ts` expects a real `DATABASE_URL`. This entry point runs the *same* `handleApi`
 * handler against PGlite so the full live flow — registration, email verification (to the test
 * sink), sessions, commands, projections — can be exercised locally and in preview environments.
 *
 * It is a development tool only: state lives in a local directory, there is no TLS and no
 * horizontal scale-out. Production uses `api/index.mjs` on Vercel.
 */
import { createServer } from 'node:http';
import { mkdirSync } from 'node:fs';
import { handleApi } from './api';
import { embeddedDatabase, migrate } from './db';
import type { ServerConfig } from './config';

const port = Number(process.env.API_PORT ?? 8787);
const dataDir = process.env.PGLITE_DATA_DIR ?? '.local/pglite';
const appUrl = process.env.APP_URL ?? `http://localhost:5173`;

const config: ServerConfig = {
  mode: 'live',
  appUrl,
  allowedOrigins: [...new Set([appUrl, ...(process.env.APP_ALLOWED_ORIGINS ?? '').split(',').map(v => v.trim()).filter(Boolean)])],
  // Satisfies the live-config gate. The connection is never dialled: `handleApi` receives the
  // already-open embedded database below.
  databaseUrl: 'embedded://local-dev',
  encryptionKey: Buffer.alloc(32, 7),
  cronSecret: 'local-dev-cron-secret-at-least-32-chars',
  secureCookies: false,
  testEmailSink: [],
};

mkdirSync(dataDir, { recursive: true });
const db = await embeddedDatabase(dataDir);
await migrate(db);

/**
 * Local convenience: surface queued mail (verification / reset / invitation links) over HTTP so a
 * developer — or an automated check — can complete the flow without a mail provider.
 */
const MAIL_ROUTE = '/api/__dev/mail';

const server = createServer(async (req, res) => {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));

  // Outbox delivery + mail inspection are dev-only affordances.
  if ((req.url ?? '').startsWith(MAIL_ROUTE)) {
    if (req.method === 'POST') {
      const { deliverOutbox } = await import('./integrations');
      const result = await deliverOutbox(db, config);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(result));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(config.testEmailSink ?? []));
    return;
  }

  const headers = new Headers();
  for (const [k, v] of Object.entries(req.headers)) if (v !== undefined) headers.set(k, Array.isArray(v) ? v.join(', ') : v);

  // Serve the request under the origin the browser actually used, so origin/CSRF checks behave
  // exactly as they do in production instead of being bypassed by a localhost mismatch.
  //
  // Both schemes are allowed for the connecting host: a preview/proxy in front of this dev server
  // terminates TLS, and `x-forwarded-proto` is not reliably forwarded by every dev proxy. Matching
  // on the host is still a genuine same-origin check — a cross-site request carries its *own*
  // origin, which cannot match the host the browser connected to.
  const host = (req.headers.host as string | undefined) ?? `localhost:${port}`;
  const origins = [`http://${host}`, `https://${host}`];
  // Per-request copy rather than mutating shared config, so the allowlist cannot grow per host.
  const requestConfig: ServerConfig = { ...config, allowedOrigins: [...new Set([...config.allowedOrigins, ...origins])] };

  const request = new Request(`${origins[1]}${req.url ?? '/'}`, {
    method: req.method ?? 'GET',
    headers,
    body: chunks.length ? Buffer.concat(chunks) : undefined,
  });

  const response = await handleApi(request, { db, config: requestConfig, clientIp: req.socket.remoteAddress ?? 'unknown' });
  const out: Record<string, string | string[]> = {};
  response.headers.forEach((v, k) => { out[k] = v; });
  const cookies = response.headers.getSetCookie();
  if (cookies.length) out['set-cookie'] = cookies;
  res.writeHead(response.status, out);
  res.end(Buffer.from(await response.arrayBuffer()));
});

server.listen(port, '0.0.0.0', () => console.log(`TechPros live API (embedded PostgreSQL) on http://0.0.0.0:${port}`));
