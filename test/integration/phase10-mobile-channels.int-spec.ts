import { METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { ModulesContainer } from '@nestjs/core';
import { REQUIRE_ANY_PERMISSION, REQUIRE_PERMISSIONS } from '../../src/rbac/decorators.js';
import { createHarness, describeDb, type Harness } from '../support/harness.js';

/**
 * Simulator report C1: a permission the phone needs must open on MOBILE (catalogue channel MOBILE or BOTH), or the
 * server refuses the call with CHANNEL_NOT_ALLOWED. Checked for every `/mobile/**` route and for the shared routes the
 * Phase 10 phone screens call (PHASE10_CONTRACT §4; list below). Routes with dynamic keys (entities, forms:
 * AuthenticatedOnly + entity.<key>.<action> checked in the service) are covered by their own suites.
 */
const PHONE_SHARED: [string, string][] = [
  ['GET', 'approvals/inbox'],
  ['GET', 'approvals/inbox/count'],
  ['GET', 'approvals/requests/:id'],
  ['POST', 'approvals/requests/:id/actions'],
  ['POST', 'approvals/bulk'],
  ['GET', 'approvals/delegations'],
  ['POST', 'approvals/delegations'],
  ['POST', 'approvals/delegations/:id/revoke'],
  ['GET', 'me/notifications'],
  ['GET', 'me/notifications/count'],
  ['POST', 'me/notifications/read'],
  ['GET', 'me/notification-preferences'],
  ['POST', 'files/presign-upload'],
  ['GET', 'files/purposes'],
];
const METHODS = ['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'ALL', 'OPTIONS', 'HEAD'];
const join = (...p: (string | undefined)[]) =>
  p
    .flatMap((x) => (x ?? '').split('/'))
    .filter(Boolean)
    .join('/');

describeDb('Phase 10 — every permission a phone route needs opens on MOBILE (simulator report C1)', () => {
  let h: Harness;
  beforeAll(async () => {
    h = await createHarness();
  });
  afterAll(async () => h?.close());

  it('/mobile/** and the shared phone routes: required keys are MOBILE or BOTH', async () => {
    const cat = new Map(
      (await h.owner.permissionCatalogue.findMany({ select: { key: true, channel: true, isActive: true } })).map(
        (p) => [p.key, p],
      ),
    );
    const routes: { route: string; all: string[]; any: string[] }[] = [];
    for (const mod of h.app.get(ModulesContainer).values()) {
      for (const ctrl of mod.controllers.values()) {
        const type = ctrl.metatype as (new (...a: never[]) => unknown) | null;
        if (!type) continue;
        const base = Reflect.getMetadata(PATH_METADATA, type) as string | string[] | undefined;
        for (const name of Object.getOwnPropertyNames(type.prototype)) {
          const fn = (type.prototype as Record<string, unknown>)[name];
          if (name === 'constructor' || typeof fn !== 'function') continue;
          const p = Reflect.getMetadata(PATH_METADATA, fn) as string | string[] | undefined;
          const m = Reflect.getMetadata(METHOD_METADATA, fn) as number | undefined;
          if (p === undefined || m === undefined) continue;
          const all = [
            ...((Reflect.getMetadata(REQUIRE_PERMISSIONS, type) as string[] | undefined) ?? []),
            ...((Reflect.getMetadata(REQUIRE_PERMISSIONS, fn) as string[] | undefined) ?? []),
          ];
          const any = (Reflect.getMetadata(REQUIRE_ANY_PERMISSION, fn) as string[] | undefined) ?? [];
          const anyClass = (Reflect.getMetadata(REQUIRE_ANY_PERMISSION, type) as string[] | undefined) ?? [];
          for (const b of [base].flat())
            for (const q of [p].flat())
              routes.push({ route: `${METHODS[m]} ${join(b, q)}`, all, any: [...any, ...anyClass] });
        }
      }
    }
    const wanted = (r: string) =>
      r.split(' ')[1]!.startsWith('mobile/') || PHONE_SHARED.some(([m, p]) => r === `${m} ${p}`);
    const phone = routes.filter((r) => wanted(r.route));
    // the list must not rot: every shared route named above exists
    for (const [m, p] of PHONE_SHARED)
      expect(
        phone.map((r) => r.route),
        `${m} ${p}`,
      ).toContain(`${m} ${p}`);
    expect(phone.length).toBeGreaterThan(40);
    const opens = (k: string) => ['MOBILE', 'BOTH'].includes(cat.get(k)?.channel ?? '');
    const bad: string[] = [];
    for (const r of phone) {
      for (const k of r.all) if (!opens(k)) bad.push(`${r.route}: ${k} (${cat.get(k)?.channel ?? 'unknown'})`);
      if (r.any.length && !r.any.some(opens)) bad.push(`${r.route}: none of ${r.any.join(' | ')} opens on MOBILE`);
    }
    // phone menu items (tabs / drawer): their any-of gate must contain a key that opens on MOBILE
    const gates = new Map((await h.owner.permissionGate.findMany()).map((g) => [g.key, g.anyOf]));
    const nav = await h.owner.navigationItem.findMany({ where: { surface: { startsWith: 'MOBILE' } } });
    expect(nav.length).toBeGreaterThan(20);
    for (const n of nav) {
      const keys = n.gateKey ? (gates.get(n.gateKey) ?? []) : n.permissionKeys;
      const concrete = keys.filter((k) => !k.includes('*'));
      if (keys.length && concrete.length === keys.length && !concrete.some(opens))
        bad.push(`nav ${n.surface}/${n.key}: none of ${keys.join(' | ')} opens on MOBILE`);
    }
    expect(bad).toEqual([]);
  });
});
