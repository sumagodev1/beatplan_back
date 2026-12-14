import { Injectable } from '@nestjs/common';
import type { Prisma } from '../generated/prisma/client.js';
import type { Tx } from '../prisma/prisma.service.js';

/** Who made a configuration change (stored on the snapshot row). */
export type ConfigActor = { type: 'PLATFORM_USER' | 'TENANT_USER' | 'SYSTEM'; id?: string | null };

/**
 * Captured configuration (tenant_config_snapshots.snapshot_data). Configuration = what an organization is SET UP with:
 * branding, policies, terminology, masters, workflow definitions and roles. Business records (users, customers,
 * visits, attendance, …) and commercial data (subscription, entitlements) are never part of a snapshot, so a
 * rollback can never touch them (I.1 "Config versions").
 */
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
  }[];
  workflows: { id: string; key: string; version: number; isPublished: boolean; definition: unknown }[];
  roles: { id: string; key: string; name: string; channel: string; permissionKeys: string[]; isSystem: boolean }[];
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
    const [terminology, lists, values, workflows, roles] = await Promise.all([
      tx.tenantTerminology.findMany({ orderBy: { key: 'asc' } }),
      tx.masterList.findMany({ orderBy: { key: 'asc' } }),
      tx.masterValue.findMany({ orderBy: [{ listId: 'asc' }, { sortOrder: 'asc' }, { code: 'asc' }] }),
      tx.workflowDefinition.findMany({ orderBy: [{ key: 'asc' }, { version: 'asc' }] }),
      tx.role.findMany({ orderBy: { key: 'asc' } }),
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
        channel: r.channel,
        permissionKeys: r.permissionKeys,
        isSystem: r.isSystem,
      })),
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
