# TechPros One — Go-Live Supply Checklist

Everything you must provide before the merged production build can serve real customers.

**Current state — verified against the live deployment on 2026-11-15, not from memory:**

| Check | Result |
|---|---|
| `GET https://techpros.com.ng/api/ready` | `{"ok":true,"database":"reachable","migrations":1}` |
| `GET https://techpros.com.ng/api/config` | `{"mode":"live","setupRequired":[],"features":{"email":true,"billing":false,"monitoring":true}}` |
| Database schema | **Applied.** Migration 1 ran during the Vercel production build. |
| Nested API routing | Works — `/api/account/sessions` returns app JSON, not a Vercel 404. |
| Marketing site + SPA | Serving on the apex, `www` 308s to it. |
| Tier A (boot) | **Done** |
| Tier B (sign-up) | **Done** — Resend verified on the apex, `features.email: true`. |
| Tier C (revenue) | **Blocked on `PAYSTACK_SECRET_KEY` only** — `features.billing: false`. |

Ten production environment variables are set. Migrations now run automatically on every
production deploy (see `docs/DEPLOYMENT.md` §3); no manual database step is outstanding.

**Verified in production (2026-11-15, deployment `dpl_86aXsE6J34jNwrwsAx4NEUXmW2sb`, commit `fdb7f95`):**
`/api/ready` → `{"ok":true,"database":"reachable","migrations":1}`; `/api/config` → live,
`setupRequired:[]`; `/terms` renders the published notice; `/api/attachments/<id>` returns a JSON
401 rather than SPA HTML, confirming nested API routing survived the deploy. One nodejs function,
cron `0 6 * * *` registered, aliases assigned to apex + www + vercel.app.

**Product completeness (2026-11-15):** plan seat/client/credit limits are now enforced, unpaid
invoices age automatically with dunning, attachments are reachable from ticket/asset/document
details, global search covers every module, and `/terms` + `/privacy` exist and are linked from
signup consent. See `tasks/completeness-audit.md`.

**Remaining before taking money:** add `PAYSTACK_SECRET_KEY` and the webhook (§5), enter the
DELGRA LTD identity on the tenant (§6), and publish Terms/Privacy (§7).

> Rotate the Aiven database password and the Resend API key: both were shared in chat during
> setup. Replace the values in Vercel, then redeploy.

---

## 0. The three tiers

| Tier | What it unlocks | Items |
|---|---|---|
| **A — Boot** | App loads instead of "Setup required" | `APP_MODE`, `APP_URL`, `DATABASE_URL`, `DATA_ENCRYPTION_KEY`, `CRON_SECRET` |
| **B — Sign-up** | People can register, verify, get invited, reset passwords | `RESEND_API_KEY`, `EMAIL_FROM` + verified sending domain |
| **C — Revenue** | Customers can pay for plans and invoices | `PAYSTACK_SECRET_KEY` + webhook + Paystack live activation |

Tier A alone gives you a working app that **nobody can create an account on** — registration
returns `503 EMAIL_NOT_CONFIGURED` (`server/auth.ts:72`). Plan for A + B together.

---

## 1. Accounts & infrastructure to provision

| # | Service | What to create | Notes / constraints from the code |
|---|---|---|---|
| 1 | **PostgreSQL 15+** | Database + user + connection string | Neon / Supabase / RDS / Cloud SQL. Pool is `max: 5` per serverless instance — prefer a **pooled** endpoint (PgBouncer/Neon pooler) to avoid connection exhaustion. |
| 2 | **Resend** | Account + **verified sending domain** | Needed for verification, invitations, password resets, notifications, scheduled reports. |
| 3 | **Paystack** | Account **activated for live payments** + settlement bank account | Live keys require Paystack business verification (CAC/RC, business bank account). Test keys work end-to-end for rehearsal. |
| 4 | **Vercel** | Already connected: `techpros-one` | Currently **Hobby**. Hobby cron = once/day only. See §5. |
| 5 | **Domain + DNS** | Already configured: `techpros.com.ng` | Apex is canonical (`APP_URL`); `www` 308s to it. Additional hosts (including `techpros-one.vercel.app`) go in `APP_ALLOWED_ORIGINS` — Paystack needs no domain registration. |
| 6 | **External scheduler** | cron-job.org / EasyCron / GitHub Actions schedule | Only if you want SLA alerts faster than daily. Calls `/api/cron/run`. |
| 7 | **Monitoring agents** | A small poller per monitored site/device | **Not shipped.** The ingest API exists; no agent binary/script does. See §7. |
| 8 | **Backups / PITR** | Enabled at your Postgres provider + a tested restore | No backup automation is in the repo. |
| 9 | **Uptime + error monitoring** | Uptime check on `/api/health`, error alerting | Recommended, not enforced by code. |

---

## 2. Environment variables — exact names, formats, validation

Set these in **Vercel → Project → Settings → Environment Variables**, scope **Production**
(and Preview if you want preview deployments to work). Never commit them.

| Key | Required for | Exact format / rule enforced in code | How to get it |
|---|---|---|---|
| `APP_MODE` | A | `live` (anything other than `demo` = live) | Set literally to `live` |
| `APP_URL` | A | Full origin, **HTTPS** on Vercel. Must equal the browser's `Origin` **exactly** — scheme + host + port. Mismatch ⇒ every write returns `403 ORIGIN_REJECTED`. | `https://app.yourdomain.ng` |
| `DATABASE_URL` | A | `postgresql://user:pass@host:5432/db?sslmode=require` — including `sslmode=require` or `verify-full` switches on TLS with **certificate verification enabled** | From your DB provider (use the pooled URI) |
| `DATABASE_CA_CERT` | A, **Aiven only** | PEM certificate; inline, `\n`-escaped, or base64 | Aiven Console → Connection information → CA certificate → Show |
| `DATABASE_POOL_MAX` | optional | positive integer, default 3 | Set 2–3; Aiven entry tier caps at 20 total |
| `DATA_ENCRYPTION_KEY` | A | **base64 of exactly 32 bytes.** Wrong length throws at boot. Encrypts MFA secrets (AES-256-GCM). | `openssl rand -base64 32` |
| `CRON_SECRET` | A | **≥ 32 characters.** Sent as `Authorization: Bearer <value>` | `openssl rand -hex 32` |
| `RESEND_API_KEY` | B | Resend secret API key | Resend dashboard → API Keys |
| `EMAIL_FROM` | B | Must be a sender on your **verified** domain, e.g. `TechPros One <no-reply@techpros.com.ng>` | Resend → Domains |
| `PAYSTACK_SECRET_KEY` | C | `sk_live_…` (or `sk_test_…` for rehearsal) | Paystack → Settings → API Keys |
| `API_PORT` | — | Local dev only. **Do not set on Vercel.** | defaults to `8787` |

### Two gotchas that will bite you

1. **One canonical origin.** If `APP_URL=https://app.techpros.com.ng` but someone opens
   `https://techpros-one.vercel.app`, reads work and **all mutations fail** (CSRF/origin check).
   Decide the canonical host and redirect the others to it.
2. **TLS certificate chain — Aiven.** Aiven uses a per-project private CA, so it needs
   `DATABASE_CA_CERT`. Support for this is now implemented (`server/db.ts`, `resolvePgConnection`)
   with 14 regression tests. Without the CA the connection fails with
   `self-signed certificate in certificate chain`. See `docs/DEPLOYMENT.md` §2a.

---

## 3. DNS records you (or your domain admin) must add

| Purpose | Record | Value |
|---|---|---|
| App host → Vercel | `CNAME app` | `cname.vercel-dns.com` (or the exact target Vercel shows) |
| Resend sending domain | `TXT` ×2–3 | SPF + DKIM values Resend generates |
| DMARC (recommended) | `TXT _dmarc` | `v=DMARC1; p=quarantine; rua=mailto:dmarc@yourdomain` |
| Email receiving for support | `MX` | Your mail provider, so `support@` / `accounts@` actually receive replies |

---

## 4. Provider-side configuration (not env vars)

### Paystack
- **Webhook URL:** `https://<your-origin>/api/webhooks/paystack`
- **Event:** `charge.success` (others are safely ignored)
- The server verifies the **HMAC SHA-512** signature and then **re-verifies the transaction**
  before granting anything. Amount, currency (`NGN`), reference and metadata must all match.
- Callback lands on `/app/admin?billing=verify&reference=…`; cancellation on `?billing=cancelled`.

### Resend
- Verify the domain in `EMAIL_FROM` **before** go-live, or all mail sits in the outbox and retries.

### Vercel
- Add the env vars, then **redeploy** (env changes are not retroactive).
- Confirm Node version (project is on 26.x; code requires ≥ 22.12).

---

## 5. Decisions only you can make

| Decision | Options | Default in code today |
|---|---|---|
| **Cron frequency** | Hobby = daily (`0 6 * * *`). For real SLA alerting you need every 1–5 min via external scheduler, or Vercel Pro. | daily |
| **Canonical domain** | `app.techpros.com.ng` vs `techpros-one.vercel.app` | none set |
| **Public demo** | Keep a demo? Set a **separate** preview/project to `APP_MODE=demo`. Live mode has no demo personas. | live = no demo |
| **Billing model** | Currently **prepaid 32-day**, renewed by a manual checkout. Not auto-recurring card charges. | prepaid |
| **Plan prices & seats** | Confirm: Starter ₦19,500/10 · Professional ₦59,500/40 · Business ₦149,500/150 · MSP Launch ₦49,500/15/5 clients · MSP Growth ₦129,500/50/20 · MSP Scale ₦299,500/150/100 | as listed |
| **Trial length** | 14 days, then writes pause until paid (exports still allowed) | 14 days |
| **Tax rates** | VAT 7.5%; WHT 5% / 10% selectable | as listed |
| **SLA calendar** | Africa/Lagos, Mon–Fri 08:00–18:00 + your public-holiday list | Mon–Fri 08–18 |
| **Attachment storage** | Files ≤3 MB, ≤10 per record, stored **inside Postgres**. Fine to start; move to S3/R2 at volume. | Postgres `bytea` |
| **Data retention** | Audit is append-only forever; outbox purged after 30 days. Define your legal retention. | as coded |

---

## 6. Business & legal content to supply

These are **not** optional for a real Nigerian deployment.

- [ ] **Terms of Service** — the sign-up consent checkbox already promises them; **no page exists**.
- [ ] **Privacy Policy / NDPA notice** — same; required before collecting personal data.
- [ ] **Privacy contact / DPO** name + email (NDPA). Consider NDPC registration if you're a major data controller.
- [ ] **Company legal name + address** for invoices (currently prints `techpros.com.ng · Lagos, Nigeria`).
- [ ] **Real bank details** — ⚠️ invoices currently print a **hardcoded placeholder**:
      `TechPros Services Ltd · GTBank 0123456789`. See §7.
- [ ] **Support email** and **accounts email** that actually receive mail
      (`support@techpros.com.ng`, `accounts@techpros.com.ng` are hardcoded today).
- [ ] **Nigerian public-holiday list** for the SLA calendar (YYYY-MM-DD).
- [ ] **Logo / favicon / OG image** — a placeholder `favicon.svg` ships; no social share image.
- [ ] **Marketing claims sign-off** — landing page asserts specific numbers and "Set up in a day".

---

## 7. Code gaps that keys alone will NOT fix

Re-audited on 2026-11-25 against the code, not from memory. Full detail and the fix for each closed
item: `docs/PRODUCTION-READINESS.md`.

| # | Gap | Status |
|---|---|---|
| 1 | Invoice bank details | **Fixed** — the print sheet reads `tenant.bankDetails`. Only the *values* are outstanding (Admin → Organisation). |
| 2 | No Terms / Privacy routes | **Fixed** — `/terms` and `/privacy` are public routes. The legal *text* is still yours to supply. |
| 3 | Setup screen blocks marketing pages | **Fixed** — `isPublicRoute()` gates the bootstrap spinner only for authenticated paths. |
| 4 | No monitoring agent shipped | **Open by design** — ingest + device tokens exist; a poller must run on customer networks. |
| 5 | "Explore the live demo" → `/login` | **Fixed** — the label now follows deployment mode. |
| 6 | Workspace URL shows a subdomain that does not exist | **Resolved** — the label was removed; the app is single-origin. |
| 7 | Assistant is deterministic analytics, not an LLM | **Open by design** — works with no API key. A real LLM is new integration work. |

Also closed since this checklist was written: credit notes, requester reopen, auto-close, agreement
expiry/renewal/termination, low-stock alerts, KB feedback, per-user email consent, and real
before/after audit diffs. See `docs/PRODUCTION-READINESS.md` for the evidence table.
