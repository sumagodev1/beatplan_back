import { Injectable } from '@nestjs/common';
import { z } from 'zod';
import type { Prisma } from '../generated/prisma/client.js';
import type { Tx } from '../prisma/prisma.service.js';

/** Who made a configuration change (stored on the snapshot row). */
export type ConfigActor = { type: 'PLATFORM_USER' | 'TENANT_USER' | 'SYSTEM'; id?: string | null };

const Labels = z.record(z.string(), z.unknown());
const Stamp = z.iso.datetime({ offset: true }).nullable();

/**
 * Captured configuration (tenant_config_snapshots.snapshot_data). Configuration = what an organization is SET UP with:
 * branding, policies, terminology, masters, workflow definitions and roles. Business records (users, customers,
 * visits, attendance, …) and commercial data (subscription, entitlements) are never part of a snapshot, so a
 * rollback can never touch them (I.1 "Config versions"). A rollback validates the stored JSON with this schema before
 * writing anything (D6). Roles carry `deletedAt` from the review fixes on (older snapshots: absent = live).
 */
export const ConfigSnapshotDataSchema = z
  .object({
    schema: z.literal(1),
    tenant: z.object({
      branding: z.record(z.string(), z.unknown()).nullable(),
      policies: z.record(z.string(), z.unknown()).nullable(),
    }),
    terminology: z.array(z.object({ id: z.uuid(), key: z.string().min(1), labels: Labels, deletedAt: Stamp })),
    masterLists: z.array(
      z.object({ id: z.uuid(), key: z.string().min(1), labels: Labels, isSystem: z.boolean(), deletedAt: Stamp }),
    ),
    masterValues: z.array(
      z.object({
        id: z.uuid(),
        listId: z.uuid(),
        code: z.string().min(1),
        labels: Labels,
        sortOrder: z.number().int(),
        active: z.boolean(),
        deletedAt: Stamp,
        /** Phase 6 attributes (absent in older snapshots → kept as they are on rollback) */
        color: z.string().nullish(),
        metadata: z.unknown().optional(),
        parentValueId: z.uuid().nullish(),
        isSystem: z.boolean().optional(),
      }),
    ),
    workflows: z.array(
      z.object({
        id: z.uuid(),
        key: z.string().min(1),
        version: z.number().int().min(1),
        isPublished: z.boolean(),
        definition: z.unknown(),
      }),
    ),
    roles: z.array(
      z.object({
        id: z.uuid(),
        key: z.string().min(1),
        name: z.string().min(1),
        /** Phase 1–3 snapshots: the role channel (ignored since Phase 4 — the channel is calculated) */
        channel: z.string().optional(),
        permissionKeys: z.array(z.string()),
        dataScope: z.string().nullish(),
        status: z.string().nullish(),
        confirmedChannel: z.string().nullish(),
        /** Phase 4 review (M12) on: absent in older snapshots = not restored */
        description: z.string().nullish(),
        policyPriority: z.number().int().optional(),
        isSystem: z.boolean(),
        deletedAt: Stamp.optional(),
      }),
    ),
    /** Role / employee policy overrides (Phase 4 review M12); absent in older snapshots = not restored */
    roleOverrides: z.array(z.object({ roleId: z.uuid(), policy: z.unknown() })).optional(),
    userOverrides: z.array(z.object({ userId: z.uuid(), policy: z.unknown() })).optional(),
  })
  .superRefine((d, ctx) => {
    const lists = new Set(d.masterLists.map((l) => l.id));
    d.masterValues.forEach((v, i) => {
      if (!lists.has(v.listId))
        ctx.addIssue({ code: 'custom', path: ['masterValues', i, 'listId'], message: 'unknown list' });
    });
    for (const area of ['terminology', 'masterLists', 'masterValues', 'workflows', 'roles'] as const) {
      const ids = d[area].map((x) => x.id);
      if (new Set(ids).size !== ids.length) ctx.addIssue({ code: 'custom', path: [area], message: 'duplicate id' });
    }
    const liveRoleKeys = d.roles.filter((r) => !r.deletedAt).map((r) => r.key);
    if (new Set(liveRoleKeys).size !== liveRoleKeys.length)
      ctx.addIssue({ code: 'custom', path: ['roles'], message: 'duplicate live role key' });
  });

/** Stored shape (what capture() writes); ConfigSnapshotDataSchema output is assignable to it. */
export type ConfigSnapshotData = {
  schema: 1;
  tenant: { branding: unknown; policies: unknown };
  terminology: { id: string; key: string; labels: unknown; deletedAt: string | null }[];
  masterLists: { id: string; key: string; labels: unknown; isSystem: boolean; deletedAt: string | null }[];
  masterValues: {
    id: string;
    listId: string;
    code: string;
    labels: unknown;
    sortOrder: number;
    active: boolean;
    deletedAt: string | null;
    color?: string | null;
    metadata?: unknown;
    parentValueId?: string | null;
    isSystem?: boolean;
  }[];
  workflows: { id: string; key: string; version: number; isPublished: boolean; definition: unknown }[];
  roles: {
    id: string;
    key: string;
    name: string;
    channel?: string;
    permissionKeys: string[];
    dataScope?: string | null;
    status?: string | null;
    confirmedChannel?: string | null;
    description?: string | null;
    policyPriority?: number;
    isSystem: boolean;
    deletedAt?: string | null;
  }[];
  roleOverrides?: { roleId: string; policy: unknown }[];
  userOverrides?: { userId: string; policy: unknown }[];
};

const iso = (d: Date | null) => (d ? d.toISOString() : null);

/**
 * Tenant configuration versioning (S02-074, A2.5 "configuration changes refresh cached settings"): every change bumps
 * tenants.config_version and stores the resulting configuration as a snapshot. Mobile apps see the new version in the
 * heartbeat (tenantConfigVersion) and re-fetch bootstrap. All methods take the caller's tenant transaction
 * (withTenant) so the change, the bump and the snapshot commit together.
 */
@Injectable()
export class TenantConfigService {
  async capture(tx: Tx, tenantId: string): Promise<ConfigSnapshotData> {
    const tenant = await tx.tenant.findUniqueOrThrow({
      where: { id: tenantId },
      select: { branding: true, policyDefaults: true },
    });
    const [terminology, lists, values, workflows, roles, roleOverrides, userOverrides] = await Promise.all([
      tx.tenantTerminology.findMany({ orderBy: { key: 'asc' } }),
      tx.masterList.findMany({ orderBy: { key: 'asc' } }),
      tx.masterValue.findMany({ orderBy: [{ listId: 'asc' }, { sortOrder: 'asc' }, { code: 'asc' }] }),
      tx.workflowDefinition.findMany({ orderBy: [{ key: 'asc' }, { version: 'asc' }] }),
      tx.role.findMany({ orderBy: { key: 'asc' } }),
      tx.rolePolicyOverride.findMany({ orderBy: { roleId: 'asc' } }),
      tx.userPolicyOverride.findMany({ orderBy: { userId: 'asc' } }),
    ]);
    return {
      schema: 1,
      tenant: { branding: tenant.branding, policies: tenant.policyDefaults },
      terminology: terminology.map((t) => ({
        id: t.id,
        key: t.key,
        labels: t.labels,
        deletedAt: iso(t.deletedAt),
      })),
      masterLists: lists.map((l) => ({
        id: l.id,
        key: l.key,
        labels: l.labels,
        isSystem: l.isSystem,
        deletedAt: iso(l.deletedAt),
      })),
      masterValues: values.map((v) => ({
        id: v.id,
        listId: v.listId,
        code: v.code,
        labels: v.labels,
        sortOrder: v.sortOrder,
        active: v.active,
        deletedAt: iso(v.deletedAt),
        color: v.color,
        metadata: v.metadata,
        parentValueId: v.parentValueId,
        isSystem: v.isSystem,
      })),
      workflows: workflows.map((w) => ({
        id: w.id,
        key: w.key,
        version: w.version,
        isPublished: w.isPublished,
        definition: w.definition,
      })),
      roles: roles.map((r) => ({
        id: r.id,
        key: r.key,
        name: r.name,
        permissionKeys: r.permissionKeys,
        dataScope: r.dataScope,
        status: r.status,
        confirmedChannel: r.confirmedChannel,
        description: r.description,
        policyPriority: r.policyPriority,
        isSystem: r.isSystem,
        deletedAt: iso(r.deletedAt),
      })),
      roleOverrides: roleOverrides.map((o) => ({ roleId: o.roleId, policy: o.policy })),
      userOverrides: userOverrides.map((o) => ({ userId: o.userId, policy: o.policy })),
    };
  }

  /** Snapshot of the CURRENT version (onboarding: version 1). */
  async snapshotCurrent(
    tx: Tx,
    tenantId: string,
    change: { changeType: string; reason?: string | null; actor: ConfigActor },
  ): Promise<number> {
    const { configVersion } = await tx.tenant.findUniqueOrThrow({
      where: { id: tenantId },
      select: { configVersion: true },
    });
    await this.store(tx, tenantId, configVersion, change);
    return configVersion;
  }

  /** config_version + 1 and a snapshot of the new state. Returns the new version. */
  async bump(
    tx: Tx,
    tenantId: string,
    change: { changeType: string; reason?: string | null; actor: ConfigActor },
  ): Promise<number> {
    const { configVersion } = await tx.tenant.update({
      where: { id: tenantId },
      data: { configVersion: { increment: 1 } },
      select: { configVersion: true },
    });
    await this.store(tx, tenantId, configVersion, change);
    return configVersion;
  }

  private async store(
    tx: Tx,
    tenantId: string,
    configVersion: number,
    change: { changeType: string; reason?: string | null; actor: ConfigActor },
  ) {
    const data = await this.capture(tx, tenantId);
    await tx.tenantConfigSnapshot.create({
      data: {
        tenantId,
        configVersion,
        snapshotData: data as unknown as Prisma.InputJsonValue,
        changeType: change.changeType,
        reason: change.reason ?? null,
        actorType: change.actor.type,
        actorId: change.actor.id ?? null,
      },
    });
  }
}
