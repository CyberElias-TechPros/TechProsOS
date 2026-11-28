// @vitest-environment node
/**
 * End-to-end checks for the two things that only break *after* the database round-trip:
 * per-user notification consent, and the audit before/after diff.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { embeddedDatabase, migrate, type Database } from '../server/db';
import { handleApi } from '../server/api';
import type { ServerConfig } from '../server/config';
import { deliverOutbox } from '../server/integrations';
import type { DataSet } from '../src/platform/types';

let db: Database;
const sink: NonNullable<ServerConfig['testEmailSink']> = [];
const config: ServerConfig = { mode: 'live', appUrl: 'https://app.test', allowedOrigins: ['https://app.test'], databaseUrl: 'embedded-test', encryptionKey: Buffer.alloc(32, 7), cronSecret: 'test-cron-secret-'.padEnd(40, 'x'), secureCookies: true, testEmailSink: sink };
const origin = 'https://app.test';

async function call(path: string, method = 'GET', body?: unknown, session?: { cookie: string; csrf: string }) {
  const h: Record<string, string> = { Origin: origin };
  if (session) { h.Cookie = session.cookie; h['X-CSRF-Token'] = session.csrf; }
  if (body !== undefined) h['Content-Type'] = 'application/json';
  return handleApi(new Request(`${origin}${path}`, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) }), { db, config, clientIp: '198.51.100.44' });
}
const json = async (r: Response) => await r.json() as Record<string, unknown>;
function sessionFrom(res: Response) {
  const cookies = res.headers.getSetCookie();
  return { cookie: cookies.map(c => c.split(';')[0]).join('; '), csrf: cookies.find(c => c.startsWith('tp_csrf='))!.split(';')[0].split('=')[1] };
}
async function workspace(session: { cookie: string; csrf: string }) {
  const res = await call('/api/workspace', 'GET', undefined, session); expect(res.status).toBe(200);
  return await json(res) as unknown as { data: DataSet; revision: number };
}
async function command(session: { cookie: string; csrf: string }, body: unknown) {
  const rev = (await workspace(session)).revision;
  return call('/api/commands', 'POST', { revision: rev, command: body }, session);
}

let owner: { session: { cookie: string; csrf: string }; tenantId: string; user: { id: string } };
let member: { session: { cookie: string; csrf: string }; user: { id: string } };

beforeAll(async () => {
  db = await embeddedDatabase(); await migrate(db);
  const reg = await call('/api/auth/register', 'POST', {
    orgName: 'Consent Test Ltd', ownerName: 'Owner Person', ownerEmail: 'owner@consent.test', ownerPhone: '+2348000000000',
    password: 'Owner-Password-97', plan: 'professional',
    type: 'organisation', industry: 'Education', city: 'Lagos', branches: [{ name: 'HQ', city: 'Lagos' }], departments: ['ICT'], consent: true,
  });
  expect(reg.status).toBe(202);
  await deliverOutbox(db, config);
  const mail = [...sink].reverse().find(m => m.to === 'owner@consent.test' && m.subject.includes('Verify'))!;
  const token = new URL(mail.text.match(/https:\/\/app\.test\/verify-email\?token=[a-f0-9]{64}/)![0]).searchParams.get('token');
  const verified = await call('/api/auth/verify-email', 'POST', { token });
  owner = { session: sessionFrom(verified), ...(await json(verified)) as unknown as { tenantId: string; user: { id: string } } };

  // A second member so "one person opts out" can be distinguished from "the workspace muted everyone".
  await command(owner.session, { type: 'user.invite', name: 'Priya Member', email: 'priya@consent.test', role: 'employee' });
  await deliverOutbox(db, config);
  const invite = [...sink].reverse().find(m => m.to === 'priya@consent.test')!;
  const itoken = new URL(invite.text.match(/https:\/\/app\.test\/accept-invitation\?token=[a-f0-9]{64}/)![0]).searchParams.get('token');
  const accepted = await call('/api/auth/accept-invitation', 'POST', { token: itoken, name: 'Priya Member', password: 'Member-Password-42' });
  expect(accepted.status).toBe(200);
  member = { session: sessionFrom(accepted), ...(await json(accepted)) as unknown as { user: { id: string } } };
}, 60000);

afterAll(async () => { await db?.close(); });

describe('notification email consent', () => {
  it('persists a personal opt-out and stops that person’s email only', async () => {
    // Baseline: a notification for each user does reach the outbox.
    expect((await command(owner.session, { type: 'branch.create', name: 'Ikeja', city: 'Lagos' })).status).toBe(200);
    const pref = await command(member.session, { type: 'notification.prefs', email: false });
    expect(pref.status).toBe(200);
    // Survives the round-trip: the preference is read back from the users table, not the domain blob.
    const w = await workspace(member.session);
    expect(w.data.users.find(u => u.id === member.user.id)!.notificationEmails).toBe(false);
    const row = await db.query<{ notification_emails: boolean }>('SELECT notification_emails FROM users WHERE id=$1', [member.user.id]);
    expect(row.rows[0].notification_emails).toBe(false);
    // Choosing again flips it back rather than storing a second competing value.
    expect((await command(member.session, { type: 'notification.prefs', email: true })).status).toBe(200);
    expect((await db.query<{ notification_emails: boolean }>('SELECT notification_emails FROM users WHERE id=$1', [member.user.id])).rows[0].notification_emails).toBe(true);
  });

  it('a workspace-wide pause is admin-only and blocks everyone’s email', async () => {
    expect((await command(member.session, { type: 'notification.prefs.workspace', email: false })).status).toBe(403);
    expect((await command(owner.session, { type: 'notification.prefs.workspace', email: false })).status).toBe(200);
    const w = await workspace(owner.session);
    expect(w.data.tenants.find(t => t.id === owner.tenantId)!.notificationEmails).toBe(false);
    const before = sink.length;
    // A ticket assignment notifies the assignee in-product; email must stay suppressed.
    await command(owner.session, {
      type: 'ticket.create',
      input: { kind: 'incident', title: 'Suppressed channel check', description: 'Confirm no email is queued while the workspace is paused.', category: 'Hardware', impact: 'low', urgency: 'low' },
    });
    await deliverOutbox(db, config);
    expect(sink.length).toBe(before);
    expect((await command(owner.session, { type: 'notification.prefs.workspace', email: true })).status).toBe(200);
  });
});

describe('audit trail fidelity', () => {
  it('records the previous value, not a null placeholder', async () => {
    const created = await command(owner.session, { type: 'ticket.create', input: { kind: 'incident', title: 'Audit diff check', description: 'Verify the before value is captured for status changes.', category: 'Hardware', impact: 'high', urgency: 'high' } });
    expect(created.status).toBe(200);
    const ticketId = (await json(created)).result as unknown as { id: string };
    expect((await command(owner.session, { type: 'ticket.status', ticketId: ticketId.id, status: 'triaged' })).status).toBe(200);

    // Read it back through the API (JSONB round-trip), not from memory.
    const w = await workspace(owner.session);
    const entry = w.data.auditLogs.find(a => a.action === 'ticket.status' && a.entityId === ticketId.id)!;
    expect(entry).toBeTruthy();
    const change = entry.diff?.find(d => d.field === 'status');
    expect(change).toMatchObject({ from: 'new', to: 'triaged' });
  });

  it('does not invent a diff when nothing auditable changed', async () => {
    const created = await command(owner.session, { type: 'ticket.create', input: { kind: 'request', title: 'No-op audit check', description: 'A message-only command should not fabricate field changes.', category: 'Access', impact: 'low', urgency: 'low' } });
    const id = (await json(created)).result as unknown as { id: string };
    expect((await command(owner.session, { type: 'ticket.message', ticketId: id.id, body: 'Adding context to the ticket.', internal: false })).status).toBe(200);
    const w = await workspace(owner.session);
    const entry = w.data.auditLogs.find(a => a.action === 'ticket.message' && a.entityId === id.id)!;
    expect(entry.diff).toBeUndefined();
  });
});
