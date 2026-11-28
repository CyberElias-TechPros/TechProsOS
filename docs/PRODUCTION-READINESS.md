# Production readiness — what was missing and what now exists

An evidence-first audit of every reachable flow in TechPros One. Each row was found by reading the
code paths (types → commands → handlers → persistence → UI), not from a feature list. The
"Fixed in" column names the module that owns the behaviour now.

**Gate as of this document:** `npm run check` green — app + server typecheck, **247 tests in 25
files**, production build, `npm audit` 0 vulnerabilities, initial JS **192.96 KB gzip** against a
300 KB budget.

---

## 1. Dead ends — a flow the UI offered but the domain refused

These are the most damaging gaps: the button existed, the user pressed it, and the system either
did nothing or contradicted itself.

| # | Gap | Why it mattered | Fixed in |
|---|---|---|---|
| 1 | Requester could not reopen a failed fix | `TICKET_TRANSITIONS` had no requester path from `resolved` back to `in_progress`, so "still broken" could only be expressed by abandoning the ticket and opening a duplicate | `operations.ts` — `resolved → in_progress` / `resolved → closed` need only `itsm.ticket.view.own`; assignee + managers notified |
| 2 | `pending → resolved` was impossible | A ticket parked awaiting the requester could not be settled when they replied; the only exit was `closed` | `TICKET_TRANSITIONS` |
| 3 | Knowledge-base "found helpful" incremented nothing | `KnowledgeArticle.helpful` was displayed in Docs but no command wrote it | `article.helpful` + `helpfulBy[]`, one vote per person |
| 4 | No credit/refund path | A paid or partially paid invoice could never be cancelled, and over-billing had **no** correction. Errors aged into the 90+ ageing bucket forever | `invoice.credit` + credits-aware `invoiceBalanceKobo` / `creditedKobo` |
| 5 | `Invoice.status` transitions were mostly dead | `partial: []` and `paid: []` meant the state machine could not represent recovery from a wrong status | `invoice.status` map rebuilt; cancellation allowed while unpaid |
| 6 | Agreements never reached `expiring` or `expired` | Both were declared in the type and read by the UI, and **nothing ever assigned them** — a lapsed contract looked identical to a healthy one and the renewal radar never cleared | scheduler transitions + `agreement.renew` / `agreement.terminate` |
| 7 | No auto-close after resolution | Resolved tickets accumulated forever unless a human closed each one | scheduler: 2 d confirmation nudge → 7 d CSAT prompt → 14 d auto-close, idempotent via `once()` |
| 8 | Requester actions notified nobody who acts | `ticket.status` called `notify(t.requesterId, …)` — telling the requester what they had just done, while the assignee never learned the ticket moved | notifications now target assignee + managers |
| 9 | CSAT was silently stored | A low score is the single strongest churn signal; nobody was told | score ≤ 2 notifies assignee + managers |
| 10 | Low stock was visible only to whoever looked | `reorderLevel` was read by a badge. A consumable that ran out overnight produced no signal until a technician could not do the job | scheduler sweep + crossing alert on `stock.adjust` + `stock.reorder_level` |
| 11 | Task assignment was silent | `task.create` wrote the row and notified no one | assignee notified |
| 12 | No per-user email opt-out | Only a workspace-wide switch existed: an administrator either mailed everyone or nobody | `User.notificationEmails` + migration v2 + two-switch delivery gate |
| 13 | Audit diff was always `from: null` | `applyCommand` mutates the dataset **in place**, so the "previous" value had already been overwritten by the time the audit entry was written. Every entry answered "what is it now?" and never "what was it?" | `captureBefore()` snapshots audited fields before the handler runs; `auditDiff()` compares against it |

## 2. Defects found while implementing the above

Each of these was a genuine bug that the first round of tests missed.

| # | Defect | Consequence | Fix |
|---|---|---|---|
| 14 | `publicUser` did not project `notification_emails` | The opt-out persisted correctly but was **invisible to the client** — the checkbox would snap back, and the setting looked broken | `server/repository.ts` projection + `AuthUserRow`/`UserRow` types |
| 15 | `agreement.terminate` forced `status: 'expired'` | A terminated contract became indistinguishable from one that merely lapsed, and the UI could not offer the right next action | distinct `terminated` status; renew refuses it, expire skips it |
| 16 | `agreement.renew` extended from the old renewal date | Renewing a contract that lapsed six months ago produced a renewal date **in the past** | extends from today when already lapsed; clears `endedAt`/`endReason` |
| 17 | A `null` audit `diff` came back as the JSON value `null` | Type says `undefined`, transport said `null` — every consumer needed a double check | normalised at the repository boundary |
| 18 | Landing CTA read "Explore the live demo" on live deployments | Led a real prospect to a password form; the demo personas only exist in demo mode | label follows deployment mode |
| 19 | `expiring`/`terminated` had no `TONE_MAP` entry | Status rendered in the default grey, so "expiring" looked like "active" at a glance | tones added |

## 3. Service-agreement lifecycle (as it now runs)

```
active ──(≤30d to renewal)──▶ expiring ──(renewal date passes)──▶ expired
   │                              │                                 │
   └──────── agreement.renew ─────┴───────────────▶ active          │
                                                                     │
   any in-force ──(agreement.terminate + reason)──▶ terminated       │
                                          (a new agreement is required)
```

- `agreementInForce()` in `metrics.ts` is the single predicate used by the client radar, the
  client list and the detail page, so no screen disagrees about whether a contract binds.
- Renewing clears the end markers; terminating records `endedAt` + `endReason` and is refused twice.

## 4. Ticket lifecycle (as it now runs)

```
new ─▶ triaged ─▶ in_progress ─▶ pending ─┐
                      ▲   │                │
                      │   └──▶ resolved ◀──┘
                      │            │  │
   requester reopen ──┘            │  └──▶ closed  (requester may confirm)
   ("still broken")               └── 2d nudge · 7d CSAT · 14d auto-close
```

| Actor | May do | Enforced by |
|---|---|---|
| Requester | reopen `resolved → in_progress`, confirm `resolved → closed`, rate | `itsm.ticket.view.own` |
| Staff | full transition set, resolution summary mandatory | `itsm.ticket.update` |
| Scheduler | auto-close after 14 d, one audit entry per ticket | `once()` dedupe |

## 5. Notification consent

Two switches, both must allow email:

| Switch | Owner | Stored in | Effect |
|---|---|---|---|
| `Tenant.notificationEmails` | workspace administrator | `tenants.data` JSONB | pauses email for the whole workspace |
| `User.notificationEmails` | the individual | `users.notification_emails` (migration v2) | pauses email for one person |

**In-product notifications are always written.** Suppressing a channel must never mean the person
misses the event entirely — it means the inbox stays quiet. Every email footer names the workspace
and links to `/app/account` so the recipient can change it in one click.

## 6. Money

```
subtotal = Σ(qty × unitPrice)
VAT      = subtotal × vatRate
total    = subtotal + VAT            ← the receivables figure
WHT      = subtotal × whtRate        ← deducted at source by the buyer
balance  = total − payments − credits
```

All arithmetic is integer kobo (`toKobo`, `lineKobo`, `totalsKobo`); naira crosses the command
boundary only. A credit note is **not** cash: it cancels part of the debt itself, which is why it is
subtracted separately and can never exceed the outstanding balance.

## 7. Remaining work (deliberately out of scope here)

| Item | Why it is not a code fix |
|---|---|
| Invoice bank details | Now printed from `tenant.bankDetails`; the **values** are business content, entered in Admin → Organisation |
| Terms / Privacy content | Routes exist; a lawyer must supply the text |
| Monitoring agent | The ingest endpoint and token issuance exist; a poller must be deployed on customer networks |
| Assistant is deterministic analytics | Works with no API key. A real LLM is a new integration, not a bug |
| Subdomain tenancy | The app is intentionally single-origin; multi-origin tenancy is an architecture change |

See `docs/GO-LIVE-CHECKLIST.md` for the credentials and business content a launch still needs.
