/**
 * Lifecycle flows that used to dead-end: credit notes, reorder thresholds, KB feedback,
 * agreement renewal/termination. Each one is a business process a user can actually reach
 * from the UI, so each one gets an asserted outcome rather than a "no crash" check.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { DEMO, DEMO_USERS } from '../src/platform/seed';
import { accessContextFor } from '../src/platform/permissions';
import { dispatch } from '../src/platform/db';
import { getData, resetWorkspaceData } from '../src/platform/store';
import { invoiceBalanceKobo, totalsKobo } from '../src/platform/money';

beforeEach(() => resetWorkspaceData());
const context = (user: string, tenant: string) => {
  const d = getData();
  return accessContextFor(d.memberships, user, tenant, d.tenants.find(t => t.id === tenant)?.providerId, d.delegations)!;
};
const run = (ctx: ReturnType<typeof context>, command: Parameters<typeof dispatch>[1]) => dispatch(ctx, command);

describe('invoice credit notes', () => {
  it('reduces the balance without touching the original invoice value', () => {
    const segun = context(DEMO_USERS.segun, DEMO.techpros);
    const invoice = getData().invoices.find(i => i.id === 'inv_a1')!;
    const originalTotal = invoiceBalanceKobo(invoice);
    const credit = Math.round(originalTotal / 100 / 4); // naira at the command boundary

    run(segun, { type: 'invoice.credit', id: invoice.id, amount: credit, reason: 'Duplicate on-site visit billed twice' });

    const after = getData().invoices.find(i => i.id === invoice.id)!;
    expect(after.credits).toHaveLength(1);
    expect(after.credits![0].amount).toBe(credit);
    expect(invoiceBalanceKobo(after)).toBe(originalTotal - credit * 100);
    // The invoice itself is immutable: only the credit ledger grows.
    expect(totalsKobo(after.items, after.vatRate, after.whtRate).total)
      .toBe(totalsKobo(invoice.items, invoice.vatRate, invoice.whtRate).total);
    expect(getData().auditLogs[0].entity).toBe('invoice');
    expect(getData().auditLogs[0].summary).toMatch(/credit note |CN-/i);
  });

  it('cannot credit more than is outstanding and can clear the balance entirely', () => {
    const segun = context(DEMO_USERS.segun, DEMO.techpros);
    const invoice = getData().invoices.find(i => i.id === 'inv_a1')!;
    const outstanding = invoiceBalanceKobo(invoice) / 100;
    expect(() => run(segun, { type: 'invoice.credit', id: invoice.id, amount: outstanding + 1, reason: 'Round-up' })).toThrow(/outstanding|balance|exceed/i);
    run(segun, { type: 'invoice.credit', id: invoice.id, amount: outstanding, reason: 'Service credit for the October outage' });
    expect(invoiceBalanceKobo(getData().invoices.find(i => i.id === invoice.id)!)).toBe(0);
    // A fully credited invoice has nothing left to collect.
    expect(() => run(segun, { type: 'invoice.credit', id: invoice.id, amount: 100, reason: 'More' })).toThrow(/outstanding|balance|exceed/i);
  });

  it('requires the finance permission', () => {
    const employee = context(DEMO_USERS.tobi, DEMO.greenfield);
    const invoice = getData().invoices.find(i => i.tenantId === DEMO.greenfield)!;
    expect(() => run(employee, { type: 'invoice.credit', id: invoice.id, amount: 100, reason: 'nope' })).toThrow(/permission/i);
  });
});

describe('stock reorder automation', () => {
  it('alerts managers exactly when a movement crosses the reorder threshold', () => {
    const kemi = context(DEMO_USERS.kemi, DEMO.greenfield);
    const item = getData().stockItems.find(s => s.id === 'st_1')!; // 480 on hand, reorder at 150
    const before = getData().notifications.filter(n => /reorder/i.test(n.title)).length;

    run(kemi, { type: 'stock.adjust', id: item.id, delta: -100, reason: 'Rollout — block B' });
    expect(getData().stockItems.find(s => s.id === item.id)!.qty).toBe(380);
    expect(getData().notifications.filter(n => /reorder/i.test(n.title)).length).toBe(before);

    run(kemi, { type: 'stock.adjust', id: item.id, delta: -260, reason: 'Rollout — block C' });
    const moved = getData().stockItems.find(s => s.id === item.id)!;
    expect(moved.qty).toBe(120);
    expect(moved.lastMovementAt).toBeTruthy();
    const alerts = getData().notifications.filter(n => /reorder level/i.test(n.title));
    // Every manager is alerted (that is the point of a manager alert), but only once per crossing.
    expect(alerts.length).toBeGreaterThan(before);
    const managers = getData().memberships.filter(m => m.tenantId === DEMO.greenfield && m.status === 'active'
      && ['org_owner', 'org_admin', 'it_manager', 'svc_delivery_manager'].includes(m.role));
    expect(alerts.length).toBe(managers.length * 1);
    expect(alerts[0].body).toMatch(/120/);

    // Staying below the threshold must not spam the same alert again.
    run(kemi, { type: 'stock.adjust', id: item.id, delta: -5, reason: 'Breakage' });
    expect(getData().notifications.filter(n => /reorder level/i.test(n.title)).length).toBe(alerts.length);
  });

  it('lets procurement retune the threshold and audits the change', () => {
    const kemi = context(DEMO_USERS.kemi, DEMO.greenfield);
    run(kemi, { type: 'stock.reorder_level', id: 'st_2', reorderLevel: 200 });
    expect(getData().stockItems.find(s => s.id === 'st_2')!.reorderLevel).toBe(200);
    const log = getData().auditLogs[0];
    expect(log.entity).toBe('stock');
    // The audit entry must say what the threshold *was*, not just what it is now.
    const change = log.diff?.find(d => d.field === 'reorderLevel');
    expect(change).toMatchObject({ from: 100, to: 200 });
    expect(() => run(kemi, { type: 'stock.reorder_level', id: 'st_2', reorderLevel: -1 })).toThrow();
  });
});

describe('knowledge base feedback', () => {
  it('counts one helpful vote per person and does not double count', () => {
    const tobi = context(DEMO_USERS.tobi, DEMO.greenfield);
    const start = getData().articles.find(a => a.id === 'kb_1')!.helpful;
    run(tobi, { type: 'article.helpful', id: 'kb_1' });
    // A second vote from the same person is refused, not silently counted twice.
    expect(() => run(tobi, { type: 'article.helpful', id: 'kb_1' })).toThrow(/already/i);
    const article = getData().articles.find(a => a.id === 'kb_1')!;
    expect(article.helpful).toBe(start + 1);
    expect(article.helpfulBy).toEqual([DEMO_USERS.tobi]);
  });
});

describe('service agreement lifecycle', () => {
  it('a lapsed agreement renews into the future, never the past', () => {
    const segun = context(DEMO_USERS.segun, DEMO.techpros);
    const agreement = getData().agreements.find(a => a.id === 'agr_3')!;
    // Force the lapsed state a real workspace reaches by simply not renewing in time.
    agreement.renewsAt = new Date(Date.now() - 20 * 86400000).toISOString();
    expect(Date.parse(agreement.renewsAt)).toBeLessThan(Date.now());
    run(segun, { type: 'agreement.renew', id: agreement.id, months: 12 });
    const renewed = getData().agreements.find(a => a.id === agreement.id)!;
    expect(renewed.status).toBe('active');
    expect(Date.parse(renewed.renewsAt)).toBeGreaterThan(Date.now() + 300 * 86400000);
    expect(renewed.renewedAt).toBeTruthy();
  });

  it('termination ends the agreement, keeps it distinguishable from expiry, and cannot be renewed', () => {
    const segun = context(DEMO_USERS.segun, DEMO.techpros);
    const agreement = getData().agreements.find(a => a.status === 'active')!;
    run(segun, { type: 'agreement.terminate', id: agreement.id, reason: 'Client moving to in-house IT' });
    const ended = getData().agreements.find(a => a.id === agreement.id)!;
    expect(ended.status).toBe('terminated');
    expect(ended.endedAt).toBeTruthy();
    expect(ended.endReason).toMatch(/in-house/);
    expect(() => run(segun, { type: 'agreement.terminate', id: agreement.id, reason: 'again' })).toThrow(/already/i);
    expect(() => run(segun, { type: 'agreement.renew', id: agreement.id, months: 12 })).toThrow(/terminated|new agreement/i);
  });

  it('renewal is a client-management action, not something any staff member can do', () => {
    const employee = context(DEMO_USERS.tobi, DEMO.greenfield);
    // Greenfield has no provider agreements of its own; the client-side record is the target.
    const agreement = getData().agreements.find(a => a.tenantId === DEMO.techpros)!;
    expect(() => run(employee, { type: 'agreement.renew', id: agreement.id, months: 12 })).toThrow(/permission/i);
  });
});

describe('per-user notification preferences', () => {
  it('stores an opt-out without disturbing the workspace default', () => {
    const tobi = context(DEMO_USERS.tobi, DEMO.greenfield);
    expect(getData().tenants.find(t => t.id === DEMO.greenfield)!.notificationEmails).not.toBe(false);
    run(tobi, { type: 'notification.prefs', email: false });
    expect(getData().users.find(u => u.id === DEMO_USERS.tobi)!.notificationEmails).toBe(false);
    expect(getData().tenants.find(t => t.id === DEMO.greenfield)!.notificationEmails).not.toBe(false);
  });

  it('only a workspace admin can pause email for everyone', () => {
    const tobi = context(DEMO_USERS.tobi, DEMO.greenfield);
    expect(() => run(tobi, { type: 'notification.prefs.workspace', email: false })).toThrow(/permission/i);
    const owner = context(DEMO_USERS.chidera, DEMO.greenfield);
    run(owner, { type: 'notification.prefs.workspace', email: false });
    expect(getData().tenants.find(t => t.id === DEMO.greenfield)!.notificationEmails).toBe(false);
  });
});
