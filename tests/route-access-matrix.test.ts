/**
 * You cannot be granted a write without the read that opens the page.
 *
 * Every module page is gated in two places: the nav (`nav.ts` `requires`) and the route guard
 * (`App.tsx` `guard(...)`). Both use the module's read permission. Roles were granted manage/
 * create/approve permissions in modules whose read permission they did not hold, so a technician
 * could manage work orders but was redirected away from the Maintenance page, and a department
 * manager could create and approve purchase orders but could not open Procurement.
 *
 * The invariant below is deliberately expressed over the permission namespace rather than the nav
 * list, so it keeps catching new mismatches as roles and pages are added.
 */
import { describe, expect, it } from 'vitest';
import { NAV } from '../src/app/nav';
import { ROLE_PERMISSIONS, type Permission } from '../src/platform/permissions';
import type { RoleId } from '../src/platform/types';

/** The permission that opens each module, taken from the real navigation model. */
const MODULE_GATE: Record<string, Permission> = Object.fromEntries(
  NAV.flatMap(g => g.items).map(i => [i.requires.split('.')[0], i.requires]),
);

/** Namespaces that carry a write permission but no comparable page gate to enforce. */
const UNGATED_NAMESPACES = new Set(['ai', 'tools', 'admin']);

const isWrite = (p: string) => /\.(create|update|assign|close|manage|approve|transfer|dispose|export)$/.test(p);

describe('role permission matrix matches the routes it must open', () => {
  const roles = Object.keys(ROLE_PERMISSIONS) as RoleId[];

  it('every navigation gate resolves to a namespace with a known gate', () => {
    for (const item of NAV.flatMap(g => g.items)) {
      expect(MODULE_GATE[item.requires.split('.')[0]], `no gate for ${item.path}`).toBeDefined();
    }
  });

  it.each(roles)('%s holds the view permission for every module it can write to', role => {
    const perms = ROLE_PERMISSIONS[role];
    const failures: string[] = [];

    const namespaces = new Set(perms.map(p => p.split('.')[0]).filter(ns => !UNGATED_NAMESPACES.has(ns)));
    for (const ns of namespaces) {
      const inNamespace = perms.filter(p => p.split('.')[0] === ns);
      if (!inNamespace.some(isWrite)) continue;

      const gate = MODULE_GATE[ns];
      if (!gate) continue;

      // ITSM scopes ticket visibility across own/team/all — any one scope opens the page.
      const satisfied = ns === 'itsm'
        ? perms.some(p => p.startsWith('itsm.ticket.view.'))
        : perms.includes(gate);
      if (!satisfied) failures.push(`can write ${ns}.* but lacks ${gate}`);
    }

    expect(failures, `${role} is locked out of a page it can write to`).toEqual([]);
  });

  it('gives every role a non-empty, duplicate-free permission set', () => {
    for (const role of roles) {
      const perms = ROLE_PERMISSIONS[role];
      expect(perms.length, `${role} has no permissions`).toBeGreaterThan(0);
      expect(new Set(perms).size, `${role} has duplicate permissions`).toBe(perms.length);
    }
  });
});
