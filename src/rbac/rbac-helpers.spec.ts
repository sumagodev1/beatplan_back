import { describe, expect, it, vi } from 'vitest';
import type { Request } from 'express';
import { type AppError } from '../common/errors/app-error.js';
import { assertAnyHeld, assertHeld, authzOf } from './assert-permission.js';
import type { Catalogue, CatalogueEntry } from './catalogue.service.js';
import { keepRoleManagers, roleManagerState } from './role-managers.js';
import { revokeLostChannels } from './revocation.js';

/** Unit tests of the shared Phase 4 helpers: in-handler permission checks, the last-role-manager guard, revocation. */

const req = (permissions?: string[]) =>
  (permissions ? { beatplan: { authz: { permissions: new Set(permissions) } } } : {}) as unknown as Request;
const caught = (fn: () => unknown): AppError => {
  try {
    fn();
  } catch (e) {
    return e as AppError;
  }
  throw new Error('expected a throw');
};

describe('assert-permission', () => {
  it('authzOf: no authorization on the request → 403 FORBIDDEN (fail closed)', () => {
    expect(caught(() => authzOf(req())).code).toBe('FORBIDDEN');
    expect(authzOf(req(['a.b.c'])).permissions.has('a.b.c')).toBe(true);
  });
  it('assertHeld names the missing key', () => {
    expect(() => assertHeld(req(['a.b.c']), 'a.b.c')).not.toThrow();
    const e = caught(() => assertHeld(req(['a.b.c']), 'device.record.wipe'));
    expect(e).toMatchObject({ code: 'FORBIDDEN', details: { permission: 'device.record.wipe' } });
  });
  it('assertAnyHeld: one key of the set is enough; none → the FIRST key + the set; empty set → refused', () => {
    expect(() =>
      assertAnyHeld(req(['visit.record.create']), ['visit.record.view', 'visit.record.create']),
    ).not.toThrow();
    const e = caught(() => assertAnyHeld(req(['x.y.z']), ['customer.record.view', 'customer.field.create']));
    expect(e).toMatchObject({
      code: 'FORBIDDEN',
      details: { permission: 'customer.record.view', anyOf: ['customer.record.view', 'customer.field.create'] },
    });
    // an unknown gate is an empty set: nobody passes (fail closed)
    expect(caught(() => assertAnyHeld(req(['x.y.z']), [])).code).toBe('FORBIDDEN');
  });
});

/** Fake tx whose role-manager count query answers the given states in order. */
const stateTx = (...states: { total: number; actor: boolean | null }[]) => {
  const q = vi.fn(() => Promise.resolve([states.shift()]));
  return { tx: { $queryRaw: q } as never, q };
};

describe('keepRoleManagers (shared SELF_LOCKOUT / LAST_ROLE_MANAGER guard)', () => {
  it('passes the change result through when nothing is lost', async () => {
    const { tx } = stateTx({ total: 2, actor: true }, { total: 2, actor: true });
    await expect(keepRoleManagers(tx, 'me', () => Promise.resolve('ok'))).resolves.toBe('ok');
  });
  it('the actor losing role.record.manage → 409 CONFLICT SELF_LOCKOUT (even when others still hold it)', async () => {
    const { tx } = stateTx({ total: 2, actor: true }, { total: 1, actor: false });
    await expect(keepRoleManagers(tx, 'me', () => Promise.resolve('x'))).rejects.toMatchObject({
      code: 'CONFLICT',
      details: { reason: 'SELF_LOCKOUT', permission: 'role.record.manage' },
    });
  });
  it('nobody left → 409 LAST_ROLE_MANAGER (actor did not hold it)', async () => {
    const { tx } = stateTx({ total: 1, actor: false }, { total: 0, actor: null });
    await expect(keepRoleManagers(tx, 'me', () => Promise.resolve('x'))).rejects.toMatchObject({
      code: 'CONFLICT',
      details: { reason: 'LAST_ROLE_MANAGER', permission: 'role.record.manage' },
    });
  });
  it('SELF_LOCKOUT wins over LAST_ROLE_MANAGER when both apply', async () => {
    const { tx } = stateTx({ total: 1, actor: true }, { total: 0, actor: null });
    await expect(keepRoleManagers(tx, 'me', () => Promise.resolve('x'))).rejects.toMatchObject({
      details: { reason: 'SELF_LOCKOUT' },
    });
  });
  it('an organization that already had no manager is not blocked (0 → 0); gaining is always fine', async () => {
    const a = stateTx({ total: 0, actor: null }, { total: 0, actor: null });
    await expect(keepRoleManagers(a.tx, 'me', () => Promise.resolve(1))).resolves.toBe(1);
    const b = stateTx({ total: 1, actor: false }, { total: 2, actor: true });
    await expect(keepRoleManagers(b.tx, 'me', () => Promise.resolve(2))).resolves.toBe(2);
  });
  it('the change runs between the two counts; a failing change propagates', async () => {
    const order: string[] = [];
    const q = vi.fn(() => {
      order.push('count');
      return Promise.resolve([{ total: 1, actor: true }]);
    });
    await keepRoleManagers({ $queryRaw: q } as never, 'me', () => Promise.resolve(order.push('change')));
    expect(order).toEqual(['count', 'change', 'count']);
    const { tx } = stateTx({ total: 1, actor: true });
    await expect(keepRoleManagers(tx, 'me', () => Promise.reject(new Error('boom')))).rejects.toThrow('boom');
  });
  it('roleManagerState: an empty answer is 0 / false', async () => {
    await expect(roleManagerState({ $queryRaw: () => Promise.resolve([]) } as never, 'me')).resolves.toEqual({
      total: 0,
      actorHolds: false,
    });
  });
});

const e = (key: string, channel: string, moduleKey: string | null = null): CatalogueEntry => ({
  key,
  groupKey: 'g',
  moduleKey,
  labels: {},
  descriptionLabels: {},
  channel: channel as CatalogueEntry['channel'],
  sensitive: false,
  isActive: true,
  sortOrder: 0,
});
const ENTRIES = [e('w.w.w', 'WEB'), e('m.m.m', 'MOBILE'), e('b.b.b', 'BOTH'), e('t.t.t', 'MOBILE', 'tasks')];
const CAT: Catalogue = { version: 1, groups: [], entries: ENTRIES, byKey: new Map(ENTRIES.map((x) => [x.key, x])) };

/** Fake tx for revokeLostChannels: first $queryRaw = live sessions, second = granting roles; $executeRaw recorded. */
function revTx(
  sessions: { id: string; user_id: string; channel: string }[],
  grants: { user_id: string; confirmed_channel: string | null; permission_keys: string[] }[],
) {
  const answers: unknown[][] = [sessions, grants];
  const exec = vi.fn((..._a: unknown[]) => Promise.resolve(1));
  const query = vi.fn((..._a: unknown[]) => Promise.resolve(answers.shift() ?? []));
  return { tx: { $queryRaw: query, $executeRaw: exec } as never, exec, query };
}
/** Values bound into a tagged-template call (strings array first, then the values). */
const boundValues = (call: unknown[]) => call.slice(1);

describe('revokeLostChannels (batched lost-channel revocation, H2)', () => {
  const now = new Date('2026-12-15T10:00:00Z');

  it('empty targets short-circuit (no query)', async () => {
    const { tx, query } = revTx([], []);
    expect(await revokeLostChannels(tx, CAT, new Set(), { userIds: [] }, now)).toBe(0);
    expect(await revokeLostChannels(tx, CAT, new Set(), { roleIds: [] }, now)).toBe(0);
    expect(query).not.toHaveBeenCalled();
  });

  it('no live session → nothing revoked, no grant query', async () => {
    const { tx, query, exec } = revTx([], []);
    expect(await revokeLostChannels(tx, CAT, new Set(), { allUsers: true }, now)).toBe(0);
    expect(query).toHaveBeenCalledTimes(1);
    expect(exec).not.toHaveBeenCalled();
  });

  it('revokes only sessions on a channel the user no longer has (union over roles, confirmed ∩ calculated)', async () => {
    const { tx, exec } = revTx(
      [
        { id: 's-web-u1', user_id: 'u1', channel: 'WEB' },
        { id: 's-mob-u1', user_id: 'u1', channel: 'MOBILE' },
        { id: 's-mob-u2', user_id: 'u2', channel: 'MOBILE' },
        { id: 's-web-u3', user_id: 'u3', channel: 'WEB' },
        { id: 's-mob-u4', user_id: 'u4', channel: 'MOBILE' },
      ],
      [
        // u1: confirmed BOTH but only a WEB key left ⇒ WEB
        { user_id: 'u1', confirmed_channel: 'BOTH', permission_keys: ['w.w.w'] },
        // u2: a WEB role + a MOBILE role ⇒ keeps MOBILE
        { user_id: 'u2', confirmed_channel: 'WEB', permission_keys: ['w.w.w'] },
        { user_id: 'u2', confirmed_channel: 'MOBILE', permission_keys: ['m.m.m'] },
        // u3: no granting role at all ⇒ loses everything
        // u4: the MOBILE key belongs to a module the plan lacks ⇒ NONE
        { user_id: 'u4', confirmed_channel: 'MOBILE', permission_keys: ['t.t.t'] },
      ],
    );
    const n = await revokeLostChannels(tx, CAT, new Set(['visits']), { allUsers: true }, now);
    expect(n).toBe(3);
    expect(exec).toHaveBeenCalledTimes(2);
    const revokedIds = boundValues(exec.mock.calls[0]!).find(Array.isArray) as string[];
    expect([...revokedIds].sort()).toEqual(['s-mob-u1', 's-mob-u4', 's-web-u3']);
  });

  it('the same module present in the plan keeps the channel (nothing revoked, no UPDATE)', async () => {
    const { tx, exec } = revTx(
      [{ id: 's', user_id: 'u4', channel: 'MOBILE' }],
      [{ user_id: 'u4', confirmed_channel: 'MOBILE', permission_keys: ['t.t.t'] }],
    );
    expect(await revokeLostChannels(tx, CAT, new Set(['tasks']), { userIds: ['u4'] }, now)).toBe(0);
    expect(exec).not.toHaveBeenCalled();
  });
});
