/**
 * The MSP delegation round-trip.
 *
 * The server derives an AccessContext from the database and uses it to project a least-privilege
 * snapshot. The browser then rebuilds an AccessContext from that snapshot alone (`useSessionInfo`)
 * to drive navigation, route guards and button visibility. If the projection drops any input that
 * `accessContextFor` needs, the client cannot reconstruct the session and the workspace dies.
 *
 * That is exactly what used to happen: memberships were filtered to the accessed tenant, so a
 * provider user inside a client workspace lost the provider membership row that resolves their
 * delegation. `useSessionInfo` returned null and every client workspace bounced to /login.
 *
 * These tests pin the invariant: projection must be lossless with respect to authorisation, and
 * the rebuilt context must be capability-identical to the server's.
 */
import { describe, expect, it } from 'vitest';
import { buildSeed, DEMO, DEMO_USERS } from '../src/platform/seed';
import { accessContextFor, can, DELEGATABLE_PERMISSIONS, type Permission } from '../src/platform/permissions';
import { projectWorkspace } from '../src/platform/reporting';

/** Mirrors useSessionInfo(): rebuild the context from the projected snapshot only. */
function rebuildClientContext(projected: ReturnType<typeof projectWorkspace>, userId: string, tenantId: string) {
  const tenant = projected.tenants.find(t => t.id === tenantId);
  return accessContextFor(projected.memberships, userId, tenantId, tenant?.providerId, projected.delegations);
}

describe('delegated access survives the projection round-trip', () => {
  it('rebuilds a provider user’s delegated context inside a client workspace', () => {
    const d = buildSeed();
    const serverCtx = accessContextFor(d.memberships, DEMO_USERS.adaeze, DEMO.stives, DEMO.techpros, d.delegations);
    expect(serverCtx?.delegated, 'fixture should exercise delegated access').toBe(true);

    const projected = projectWorkspace(d, serverCtx!);
    const clientCtx = rebuildClientContext(projected, DEMO_USERS.adaeze, DEMO.stives);

    expect(clientCtx, 'client cannot see its own workspace — the shell would redirect to /login').not.toBeNull();
    expect(clientCtx!.delegated).toBe(true);
    expect(clientCtx!.role).toBe(serverCtx!.role);
  });

  it('grants the client context exactly the permissions the server enforces', () => {
    const d = buildSeed();
    const serverCtx = accessContextFor(d.memberships, DEMO_USERS.adaeze, DEMO.stives, DEMO.techpros, d.delegations)!;
    const projected = projectWorkspace(d, serverCtx);
    const clientCtx = rebuildClientContext(projected, DEMO_USERS.adaeze, DEMO.stives)!;

    const differing = DELEGATABLE_PERMISSIONS.filter(p => can(serverCtx, p) !== can(clientCtx, p));
    expect(differing, 'UI capability drift from server enforcement').toEqual([]);
  });

  it('never widens access: a non-delegatable permission stays denied on the client', () => {
    const d = buildSeed();
    const serverCtx = accessContextFor(d.memberships, DEMO_USERS.adaeze, DEMO.stives, DEMO.techpros, d.delegations)!;
    const clientCtx = rebuildClientContext(projectWorkspace(d, serverCtx), DEMO_USERS.adaeze, DEMO.stives)!;

    for (const blocked of ['admin.org', 'admin.users', 'finance.invoice.manage', 'clients.client.manage'] as Permission[]) {
      expect(can(serverCtx, blocked), `server should deny ${blocked}`).toBe(false);
      expect(can(clientCtx, blocked), `client must not invent ${blocked}`).toBe(false);
    }
  });

  it('does not leak other tenants’ memberships through the projection', () => {
    const d = buildSeed();
    const serverCtx = accessContextFor(d.memberships, DEMO_USERS.adaeze, DEMO.stives, DEMO.techpros, d.delegations)!;
    const projected = projectWorkspace(d, serverCtx);

    // The provider's own row is required to resolve the grant; everyone else's must not appear.
    const foreignMemberNames = projected.memberships
      .filter(m => m.userId !== DEMO_USERS.adaeze && m.tenantId !== DEMO.stives)
      .map(m => m.userId);
    expect(foreignMemberNames).toEqual([]);
  });

  it('keeps a direct (non-delegated) member’s context intact', () => {
    const d = buildSeed();
    const serverCtx = accessContextFor(d.memberships, DEMO_USERS.ifeoma, DEMO.stives, DEMO.techpros, d.delegations)!;
    expect(serverCtx.delegated).toBe(false);

    const clientCtx = rebuildClientContext(projectWorkspace(d, serverCtx), DEMO_USERS.ifeoma, DEMO.stives);
    expect(clientCtx).not.toBeNull();
    expect(clientCtx!.role).toBe(serverCtx.role);
  });
});
