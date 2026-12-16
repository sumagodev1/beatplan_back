import { DataScope, type Prisma } from '../generated/prisma/client.js';
import type { Tx } from '../prisma/prisma.service.js';
import type { ConfigSnapshotData } from './tenant-config.service.js';

/**
 * Configuration rollback planner (D6, F9 / C-L3). Compares the live configuration with a snapshot and returns
 *  - `changes` (what the preview shows and what the rollback writes: area, key, from, to),
 *  - `security` (the subset that changes who can do what: auth / device policy sections and role permissions /
 *    channel / existence) and
 *  - `apply(tx)` that writes exactly those changes.
 * Preview and rollback share this one diff, so a confirmed preview is what gets applied.
 */
export type RollbackArea =
  'branding' | 'policies' | 'terminology' | 'masterLists' | 'masterValues' | 'workflows' | 'roles' | 'permissions';
export type RollbackChange = { area: RollbackArea; key: string; from: unknown; to: unknown };

/**
 * Policy sections (top-level keys of tenants.policy_defaults) that are security relevant: sign-in, OTP / password
 * rules, sessions and device binding. A rollback touching any of them needs `confirmSecurityChanges: true`.
 */
export const SECURITY_POLICY_SECTIONS = [
  'auth',
  'device',
  'security',
  'session',
  'sessions',
  'password',
  'otp',
] as const;

/** Shared with the web (D6): a policy key is security relevant when it is a listed section or starts with one of these. */
export const SECURITY_POLICY_PREFIXES = ['auth', 'security', 'session', 'password'] as const;
export const isSecurityPolicyKey = (key: string): boolean =>
  (SECURITY_POLICY_SECTIONS as readonly string[]).includes(key) ||
  SECURITY_POLICY_PREFIXES.some((p) => key.toLowerCase().startsWith(p));

const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
const obj = (v: unknown): Record<string, unknown> =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
const json = (v: unknown) => (v ?? {}) as Prisma.InputJsonValue;

type RoleView = {
  name: string;
  permissionKeys: string[];
  dataScope: string | null;
  description: string | null;
  policyPriority: number;
};
type RoleLike = {
  name: string;
  permissionKeys: string[];
  dataScope?: string | null;
  description?: string | null;
  policyPriority?: number;
};
/** `base` fills fields an older snapshot does not carry (they are then not restored, so they compare equal). */
const roleView = (r: RoleLike, base?: RoleLike): RoleView => ({
  name: r.name,
  permissionKeys: [...r.permissionKeys].sort(),
  dataScope: r.dataScope ?? null,
  description: (r.description === undefined ? base?.description : r.description) ?? null,
  policyPriority: r.policyPriority ?? base?.policyPriority ?? 0,
});
/** Calculated channel (F.6) of a permission set in this organization — supplied by the caller (catalogue + plan). */
export type ChannelFor = (permissionKeys: string[]) => 'WEB' | 'MOBILE' | 'BOTH' | 'NONE';
type RoleStatusValue = 'DRAFT' | 'PENDING_CHANNEL_CONFIRMATION' | 'ACTIVE' | 'RECONFIRMATION_REQUIRED' | 'INACTIVE';
type ScopeValue = 'OWN' | 'REPORTING_SUBTREE' | 'TERRITORY_SUBTREE' | 'ORG';
const SCOPES = new Set<string>(Object.values(DataScope));

/**
 * Role state after restoring `permissionKeys` (§3 state machine): a calculated channel equal to the confirmed one keeps
 * / restores ACTIVE; a changed channel on a confirmed role needs reconfirmation (users keep the confirmed channel);
 * an unconfirmed role waits for confirmation. No permission → DRAFT, or INACTIVE when it was ever confirmed (the normal
 * edit path refuses an active role without permissions, review M12). INACTIVE stays INACTIVE.
 */
function restoredState(
  calc: 'WEB' | 'MOBILE' | 'BOTH' | 'NONE',
  current: { status: string; confirmedChannel: string | null } | null,
  snapConfirmed: string | null | undefined,
): { status: RoleStatusValue; confirmedChannel: string | null } {
  if (current?.status === 'INACTIVE') return { status: 'INACTIVE', confirmedChannel: current.confirmedChannel };
  const confirmed = current?.confirmedChannel ?? snapConfirmed ?? null;
  if (calc === 'NONE') return { status: confirmed ? 'INACTIVE' : 'DRAFT', confirmedChannel: confirmed };
  if (confirmed === calc) return { status: 'ACTIVE', confirmedChannel: confirmed };
  return {
    status: confirmed ? 'RECONFIRMATION_REQUIRED' : 'PENDING_CHANNEL_CONFIRMATION',
    confirmedChannel: confirmed,
  };
}

export type RollbackPlan = {
  changes: RollbackChange[];
  security: RollbackChange[];
  warnings: string[];
  apply: (
    tx: Tx,
    reason: string,
  ) => Promise<{
    terminology: number;
    masterLists: number;
    masterValues: number;
    workflows: number;
    roles: number;
    policyOverrides: number;
  }>;
};

export async function planRollback(
  tx: Tx,
  tenantId: string,
  version: number,
  data: ConfigSnapshotData,
  channelFor: ChannelFor,
): Promise<RollbackPlan> {
  const changes: RollbackChange[] = [];
  const security: RollbackChange[] = [];
  const warnings: string[] = [];
  const ops: ((tx: Tx, now: Date, reason: string) => Promise<void>)[] = [];
  const counts = { terminology: 0, masterLists: 0, masterValues: 0, workflows: 0, roles: 0, policyOverrides: 0 };
  /** role_versions row for every role the rollback writes (history is complete, review M12). */
  const history = async (
    t: Tx,
    role: { id: string; version: number; key: string; status: string; permissionKeys: string[] },
    reason: string,
  ) => {
    await t.roleVersion.create({
      data: {
        tenantId,
        roleId: role.id,
        version: role.version,
        action: 'rolled_back',
        snapshot: { key: role.key, status: role.status, permissionKeys: [...role.permissionKeys].sort() },
        actorUserId: null,
        reason: `Rollback to version ${version}: ${reason}`,
      },
    });
  };
  const change = (c: RollbackChange, isSecurity = false) => {
    changes.push(c);
    if (isSecurity) security.push(c);
  };

  const [tenant, terms, lists, values, workflows, roles] = await Promise.all([
    tx.tenant.findUniqueOrThrow({ where: { id: tenantId }, select: { branding: true, policyDefaults: true } }),
    tx.tenantTerminology.findMany({ orderBy: { key: 'asc' } }),
    tx.masterList.findMany({ orderBy: { key: 'asc' } }),
    tx.masterValue.findMany({ orderBy: [{ listId: 'asc' }, { code: 'asc' }] }),
    tx.workflowDefinition.findMany({ orderBy: [{ key: 'asc' }, { version: 'asc' }] }),
    tx.role.findMany({ orderBy: { key: 'asc' } }),
  ]);

  // ── branding / policies (per top-level key) ──
  const wantBranding = obj(data.tenant.branding);
  const wantPolicies = obj(data.tenant.policies);
  let tenantChanged = false;
  for (const [area, cur, want] of [
    ['branding', obj(tenant.branding), wantBranding],
    ['policies', obj(tenant.policyDefaults), wantPolicies],
  ] as const) {
    for (const key of [...new Set([...Object.keys(cur), ...Object.keys(want)])].sort()) {
      if (same(cur[key], want[key])) continue;
      tenantChanged = true;
      change(
        { area, key, from: cur[key] ?? null, to: want[key] ?? null },
        area === 'policies' && isSecurityPolicyKey(key),
      );
    }
  }
  if (tenantChanged) {
    ops.push(async (t) => {
      await t.tenant.update({
        where: { id: tenantId },
        // policy_version moves too: an open policy editor must reload (M16).
        data: {
          branding: json(data.tenant.branding),
          policyDefaults: json(data.tenant.policies),
          policyVersion: { increment: 1 },
        },
      });
    });
  }

  // ── terminology / master lists: labels + soft delete ──
  const softRows = <C extends { id: string; key: string; labels: unknown; deletedAt: Date | null }>(
    area: 'terminology' | 'masterLists',
    current: C[],
    snap: { id: string; key: string; labels: unknown; deletedAt: string | null }[],
    write: (
      t: Tx,
      id: string,
      d: { labels: Prisma.InputJsonValue; deletedAt: Date | null; now: Date },
    ) => Promise<unknown>,
    create: (t: Tx, w: (typeof snap)[number], now: Date) => Promise<unknown>,
  ) => {
    const bySnap = new Map(snap.map((x) => [x.id, x]));
    for (const cur of current) {
      const want = bySnap.get(cur.id);
      const deleted = want ? !!want.deletedAt : true;
      if (!want && cur.deletedAt) continue;
      if (want && same(cur.labels, want.labels) && !!cur.deletedAt === deleted) continue;
      change({
        area,
        key: cur.key,
        from: cur.deletedAt ? null : cur.labels,
        to: deleted ? null : (want?.labels ?? cur.labels),
      });
      ops.push(async (t, now) => {
        await write(t, cur.id, {
          labels: json(want?.labels ?? cur.labels),
          deletedAt: deleted ? (cur.deletedAt ?? now) : null,
          now,
        });
        counts[area]++;
      });
    }
    for (const want of snap) {
      if (current.some((x) => x.id === want.id)) continue;
      change({ area, key: want.key, from: null, to: want.deletedAt ? null : want.labels });
      ops.push(async (t, now) => {
        await create(t, want, now);
        counts[area]++;
      });
    }
  };
  softRows(
    'terminology',
    terms,
    data.terminology,
    (t, id, d) =>
      t.tenantTerminology.update({
        where: { id },
        data: { labels: d.labels, deletedAt: d.deletedAt, version: { increment: 1 }, updatedAt: d.now },
      }),
    (t, w, now) =>
      t.tenantTerminology.create({
        data: {
          id: w.id,
          tenantId,
          key: w.key,
          labels: json(w.labels),
          deletedAt: w.deletedAt ? new Date(w.deletedAt) : null,
          updatedAt: now,
        },
      }),
  );
  const listSnap = new Map(data.masterLists.map((x) => [x.id, x]));
  softRows(
    'masterLists',
    lists,
    data.masterLists,
    (t, id, d) =>
      t.masterList.update({
        where: { id },
        data: { labels: d.labels, deletedAt: d.deletedAt, version: { increment: 1 }, updatedAt: d.now },
      }),
    (t, w, now) =>
      t.masterList.create({
        data: {
          id: w.id,
          tenantId,
          key: w.key,
          labels: json(w.labels),
          isSystem: listSnap.get(w.id)?.isSystem ?? false,
          deletedAt: w.deletedAt ? new Date(w.deletedAt) : null,
          updatedAt: now,
        },
      }),
  );

  // ── master values ──
  const listKey = new Map<string, string>([
    ...data.masterLists.map((l) => [l.id, l.key] as const),
    ...lists.map((l) => [l.id, l.key] as const),
  ]);
  const vKey = (v: { listId: string; code: string }) => `${listKey.get(v.listId) ?? v.listId}:${v.code}`;
  const vView = (v: {
    labels: unknown;
    sortOrder: number;
    active: boolean;
    color?: string | null;
    metadata?: unknown;
  }) => ({
    labels: v.labels,
    sortOrder: v.sortOrder,
    active: v.active,
    ...(v.color !== undefined ? { color: v.color } : {}),
    ...(v.metadata !== undefined ? { metadata: v.metadata } : {}),
  });
  // Phase 6 attributes: compared / restored only when the snapshot carries them (older snapshots keep current values).
  const extrasSame = (
    cur: { color: string | null; metadata: unknown; parentValueId: string | null },
    want: { color?: string | null; metadata?: unknown; parentValueId?: string | null },
  ) =>
    (want.color === undefined || (want.color ?? null) === cur.color) &&
    (want.metadata === undefined || same(cur.metadata, want.metadata)) &&
    (want.parentValueId === undefined || (want.parentValueId ?? null) === cur.parentValueId);
  const valueSnap = new Map(data.masterValues.map((x) => [x.id, x]));
  for (const cur of values) {
    const want = valueSnap.get(cur.id);
    const deleted = want ? !!want.deletedAt : true;
    if (!want && cur.deletedAt) continue;
    if (
      want &&
      same(cur.labels, want.labels) &&
      cur.sortOrder === want.sortOrder &&
      cur.active === want.active &&
      extrasSame(cur, want) &&
      !!cur.deletedAt === deleted
    )
      continue;
    change({
      area: 'masterValues',
      key: vKey(cur),
      from: cur.deletedAt ? null : vView(cur),
      to: deleted || !want ? null : vView(want),
    });
    ops.push(async (t, now) => {
      await t.masterValue.update({
        where: { id: cur.id },
        data: {
          labels: json(want?.labels ?? cur.labels),
          sortOrder: want?.sortOrder ?? cur.sortOrder,
          active: want?.active ?? false,
          ...(want?.color !== undefined ? { color: want.color } : {}),
          ...(want?.metadata !== undefined ? { metadata: json(want.metadata) } : {}),
          ...(want?.parentValueId !== undefined ? { parentValueId: want.parentValueId } : {}),
          deletedAt: deleted ? (cur.deletedAt ?? now) : null,
          version: { increment: 1 },
          updatedAt: now,
        },
      });
      counts.masterValues++;
    });
  }
  for (const want of data.masterValues) {
    if (values.some((x) => x.id === want.id)) continue;
    change({ area: 'masterValues', key: vKey(want), from: null, to: want.deletedAt ? null : vView(want) });
    ops.push(async (t, now) => {
      await t.masterValue.create({
        data: {
          id: want.id,
          tenantId,
          listId: want.listId,
          code: want.code,
          labels: json(want.labels),
          sortOrder: want.sortOrder,
          active: want.active,
          color: want.color ?? null,
          metadata: json(want.metadata ?? {}),
          parentValueId: want.parentValueId ?? null,
          isSystem: want.isSystem ?? false,
          deletedAt: want.deletedAt ? new Date(want.deletedAt) : null,
          updatedAt: now,
        },
      });
      counts.masterValues++;
    });
  }

  // ── workflow publication (definitions are immutable versions) ──
  const wfSnap = new Map(data.workflows.map((x) => [x.id, x]));
  // Unpublish before publish: one current version per key (workflow_definitions_current_uq, Phase 6).
  const wfOrdered = [...workflows].sort(
    (a, b) => Number(wfSnap.get(a.id)?.isPublished ?? false) - Number(wfSnap.get(b.id)?.isPublished ?? false),
  );
  for (const cur of wfOrdered) {
    const want = wfSnap.get(cur.id)?.isPublished ?? false;
    if (cur.isPublished === want) continue;
    change({ area: 'workflows', key: `${cur.key}@${cur.version}`, from: cur.isPublished, to: want });
    ops.push(async (t) => {
      await t.workflowDefinition.update({ where: { id: cur.id }, data: { isPublished: want } });
      counts.workflows++;
    });
  }
  for (const want of data.workflows) {
    if (workflows.some((x) => x.id === want.id)) continue;
    change({ area: 'workflows', key: `${want.key}@${want.version}`, from: null, to: want.isPublished });
    ops.push(async (t) => {
      await t.workflowDefinition.create({
        data: {
          id: want.id,
          tenantId,
          key: want.key,
          version: want.version,
          isPublished: want.isPublished,
          definition: json(want.definition),
        },
      });
      counts.workflows++;
    });
  }

  // ── roles: soft delete, never hard delete; held roles and key clashes are kept with a warning ──
  const roleSnap = new Map(data.roles.map((x) => [x.id, x]));
  const liveKeys = new Map(roles.filter((r) => !r.deletedAt).map((r) => [r.key, r.id]));
  const removedKeys = new Set<string>();
  for (const cur of roles) {
    if (cur.deletedAt) continue;
    const want = roleSnap.get(cur.id);
    if (want && !want.deletedAt) continue; // handled below (update)
    const holders = await tx.userRole.count({ where: { roleId: cur.id } });
    if (holders > 0) {
      warnings.push(`Role ${cur.key} was created after version ${version} and still has ${holders} user(s); kept`);
      continue;
    }
    removedKeys.add(cur.key);
    change({ area: 'roles', key: cur.key, from: roleView(cur), to: null }, true);
    ops.push(async (t, now, reason) => {
      const r = await t.role.update({
        where: { id: cur.id },
        data: { deletedAt: now, version: { increment: 1 }, updatedAt: now },
      });
      await history(t, r, reason);
      counts.roles++;
    });
  }
  for (const want of data.roles) {
    if (want.deletedAt) continue;
    const cur = roles.find((r) => r.id === want.id);
    const holder = liveKeys.get(want.key);
    const clash = holder !== undefined && holder !== want.id && !removedKeys.has(want.key);
    if ((!cur || cur.deletedAt) && clash) {
      warnings.push(
        `Role ${want.key} of version ${version} was not restored: the key is now used by another role, which is kept`,
      );
      continue;
    }
    if (cur && !cur.deletedAt) {
      if (same(roleView(cur), roleView(want, cur))) continue;
      const sec =
        !same(roleView(cur).permissionKeys, roleView(want).permissionKeys) ||
        (want.dataScope != null && want.dataScope !== cur.dataScope);
      change({ area: 'roles', key: want.key, from: roleView(cur), to: roleView(want, cur) }, sec);
      if (!same(roleView(cur).permissionKeys, roleView(want).permissionKeys)) {
        // Separate row so the web can list permission changes on their own (area `permissions`, D6).
        change(
          { area: 'permissions', key: want.key, from: roleView(cur).permissionKeys, to: roleView(want).permissionKeys },
          true,
        );
      }
      const calc = channelFor(want.permissionKeys);
      const state = restoredState(calc, cur, want.confirmedChannel);
      ops.push(async (t, now, reason) => {
        const r = await t.role.update({
          where: { id: cur.id },
          data: {
            name: want.name,
            permissionKeys: want.permissionKeys,
            ...(want.dataScope && SCOPES.has(want.dataScope) ? { dataScope: want.dataScope as ScopeValue } : {}),
            ...(want.description !== undefined ? { description: want.description } : {}),
            ...(want.policyPriority !== undefined ? { policyPriority: want.policyPriority } : {}),
            calculatedChannel: calc,
            status: state.status,
            version: { increment: 1 },
            updatedAt: now,
          },
        });
        await history(t, r, reason);
        counts.roles++;
      });
      continue;
    }
    change({ area: 'roles', key: want.key, from: null, to: roleView(want) }, true);
    ops.push(async (t, now, reason) => {
      const calc = channelFor(want.permissionKeys);
      const state = restoredState(
        calc,
        cur ? { status: cur.status, confirmedChannel: cur.confirmedChannel } : null,
        want.confirmedChannel,
      );
      const fields = {
        name: want.name,
        permissionKeys: want.permissionKeys,
        ...(want.dataScope && SCOPES.has(want.dataScope) ? { dataScope: want.dataScope as ScopeValue } : {}),
        ...(want.description !== undefined ? { description: want.description } : {}),
        ...(want.policyPriority !== undefined ? { policyPriority: want.policyPriority } : {}),
        calculatedChannel: calc,
        status: state.status,
        confirmedChannel: state.confirmedChannel,
      };
      // Restore the same row (same id → user_roles references and audit trails stay valid).
      const r = cur
        ? await t.role.update({
            where: { id: cur.id },
            data: { ...fields, deletedAt: null, version: { increment: 1 }, updatedAt: now },
          })
        : await t.role.create({ data: { id: want.id, tenantId, key: want.key, isSystem: want.isSystem, ...fields } });
      await history(t, r, reason);
      counts.roles++;
    });
  }

  // ── role / employee policy overrides (snapshots from the Phase 4 review on; older ones leave them as they are) ──
  const overrideRows = <K extends 'roleId' | 'userId'>(
    kind: 'role' | 'user',
    idKey: K,
    current: ({ id: string; policy: unknown } & Record<K, string>)[],
    want: ({ policy: unknown } & Record<K, string>)[] | undefined,
    label: (id: string) => string,
    write: (t: Tx, row: { id: string } | null, ownerId: string, policy: Prisma.InputJsonValue) => Promise<unknown>,
  ) => {
    if (!want) return;
    const wantOf = new Map(want.map((w) => [w[idKey], w.policy]));
    const ids = new Set([...current.map((c) => c[idKey]), ...wantOf.keys()]);
    for (const ownerId of [...ids].sort()) {
      const cur = current.find((c) => c[idKey] === ownerId) ?? null;
      const from = obj(cur?.policy);
      const to = obj(wantOf.get(ownerId));
      if (same(from, to)) continue;
      change({ area: 'policies', key: `${kind}Override:${label(ownerId)}`, from, to });
      // Cleared overrides keep their row with {} (version keeps counting: optimistic locking stays sound).
      ops.push(async (t) => {
        await write(t, cur, ownerId, json(to));
        counts.policyOverrides++;
      });
    }
  };
  const [roleOverrides, userOverrides] = await Promise.all([
    tx.rolePolicyOverride.findMany(),
    tx.userPolicyOverride.findMany(),
  ]);
  const roleKey = new Map(roles.map((r) => [r.id, r.key]));
  const liveRoleIds = new Set(roles.map((r) => r.id).concat(data.roles.map((r) => r.id)));
  overrideRows(
    'role',
    'roleId',
    roleOverrides,
    data.roleOverrides?.filter((o) => liveRoleIds.has(o.roleId)),
    (id) => roleKey.get(id) ?? id,
    (t, row, roleId, policy) =>
      row
        ? t.rolePolicyOverride.update({ where: { id: row.id }, data: { policy, version: { increment: 1 } } })
        : t.rolePolicyOverride.create({ data: { tenantId, roleId, policy } }),
  );
  overrideRows(
    'user',
    'userId',
    userOverrides,
    data.userOverrides,
    (id) => id,
    (t, row, userId, policy) =>
      row
        ? t.userPolicyOverride.update({ where: { id: row.id }, data: { policy, version: { increment: 1 } } })
        : t.userPolicyOverride.create({ data: { tenantId, userId, policy } }),
  );

  return {
    changes,
    security,
    warnings,
    apply: async (t: Tx, reason: string) => {
      const now = new Date();
      // Soft deletes of roles run before restores so a key freed in this rollback can be taken by the restored row;
      // overrides run last (a restored role row exists before its override).
      for (const op of ops) await op(t, now, reason);
      return counts;
    },
  };
}
