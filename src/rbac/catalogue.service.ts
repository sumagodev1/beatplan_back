import { Injectable } from '@nestjs/common';
import type { LanguageLabels } from '../contracts/common.js';
import { PrismaService, type Tx } from '../prisma/prisma.service.js';
import { SharedCache } from '../prisma/shared-cache.js';
import { type ChannelEntry, channelOf, type PermissionChannel, type RoleChannel } from './channel.js';

export type CatalogueEntry = {
  key: string;
  groupKey: string;
  moduleKey: string | null;
  labels: LanguageLabels;
  descriptionLabels: LanguageLabels;
  channel: PermissionChannel;
  sensitive: boolean;
  isActive: boolean;
  sortOrder: number;
};
export type CatalogueGroup = { key: string; labels: LanguageLabels; sortOrder: number };
export type Catalogue = {
  version: number;
  groups: CatalogueGroup[];
  entries: CatalogueEntry[];
  byKey: ReadonlyMap<string, CatalogueEntry>;
};

/** Why a permission cannot be selected / granted in an organization right now (null = selectable). */
export type Unavailable = null | 'MODULE_NOT_ENABLED';

const CACHE_MS = 30_000;
const asLabels = (v: unknown): LanguageLabels => (v && typeof v === 'object' ? v : {});

/**
 * Permission catalogue reader (platform table, Sumago-maintained). Rows are cached briefly in memory; tenants never
 * write the catalogue, so a short cache is safe (a Sumago catalogue release is visible within CACHE_MS).
 */
@Injectable()
export class PermissionCatalogueService {
  private readonly platform: SharedCache<'platform', Catalogue>;
  private readonly tenants: SharedCache<string, Catalogue>;

  constructor(prisma: PrismaService) {
    this.platform = new SharedCache(prisma, { ttlMs: CACHE_MS, load: (db) => this.read(db) });
    this.tenants = new SharedCache(prisma, {
      ttlMs: CACHE_MS,
      max: 2000,
      tenantOf: (id) => id,
      load: (tx) => this.loadTx(tx),
    });
  }

  /**
   * The platform catalogue, or — with `tenantId` — the platform catalogue plus the organization's generated permissions
   * (tenant_permissions: entity.<key>.<action>, Phase 6). The tenant part is cached CACHE_MS per tenant and dropped
   * at once in this process by invalidate(tenantId) when an entity is published / (de)activated.
   */
  load(tenantId?: string, authzVersion?: number): Promise<Catalogue> {
    // With the caller's tenant `authzVersion` (L5/L6): an entry is reused only for the same version — generating /
    // (de)activating entity permissions bumps it in the same transaction, so every process sees the change from the
    // first request after the commit (a reload that raced the commit is cached under the OLD version only).
    return tenantId ? this.tenants.get(tenantId, authzVersion) : this.platform.get('platform');
  }

  /** Uncached merge inside the caller's tenant transaction (authorization resolution sees new keys at once). */
  async loadTx(tx: Tx): Promise<Catalogue> {
    const base = await this.platform.get('platform');
    return merge(base, await tx.tenantPermission.findMany({ orderBy: { key: 'asc' } }));
  }

  /** Drops the in-memory copy (tests / catalogue release); with a tenant id only that organization's merge. */
  invalidate(tenantId?: string): void {
    this.tenants.invalidate(tenantId);
    if (!tenantId) this.platform.invalidate();
  }

  private async read(db: Pick<Tx, 'permissionGroup' | 'permissionCatalogue'>): Promise<Catalogue> {
    const groups = await db.permissionGroup.findMany({ orderBy: [{ sortOrder: 'asc' }, { key: 'asc' }] });
    const rows = await db.permissionCatalogue.findMany({ orderBy: [{ sortOrder: 'asc' }, { key: 'asc' }] });
    const entries: CatalogueEntry[] = rows.map((r) => ({
      key: r.key,
      groupKey: r.groupKey,
      moduleKey: r.moduleKey,
      labels: asLabels(r.labels),
      descriptionLabels: asLabels(r.descriptionLabels),
      channel: r.channel as PermissionChannel,
      sensitive: r.sensitive,
      isActive: r.isActive,
      sortOrder: r.sortOrder,
    }));
    return {
      version: rows.reduce((m, r) => Math.max(m, r.catalogueVersion), 0),
      groups: groups.map((g) => ({ key: g.key, labels: asLabels(g.labels), sortOrder: g.sortOrder })),
      entries,
      byKey: new Map(entries.map((e) => [e.key, e])),
    };
  }
}

type TenantPermissionRow = {
  key: string;
  groupKey: string;
  moduleKey: string | null;
  labels: unknown;
  channel: string;
  sensitive: boolean;
  isActive: boolean;
  sortOrder: number;
};

/** Platform catalogue + an organization's generated rows (a platform key always wins). */
function merge(base: Catalogue, rows: TenantPermissionRow[]): Catalogue {
  if (!rows.length) return base;
  const extra: CatalogueEntry[] = rows
    .filter((r) => !base.byKey.has(r.key))
    .map((r) => ({
      key: r.key,
      groupKey: r.groupKey,
      moduleKey: r.moduleKey,
      labels: asLabels(r.labels),
      descriptionLabels: {},
      channel: r.channel as PermissionChannel,
      sensitive: r.sensitive,
      isActive: r.isActive,
      sortOrder: 100_000 + r.sortOrder,
    }));
  const entries = [...base.entries, ...extra];
  return { ...base, entries, byKey: new Map(entries.map((e) => [e.key, e])) };
}

/** Selectability of a catalogue row for an organization with these enabled modules (F.6). */
export function unavailableReason(e: CatalogueEntry, modules: ReadonlySet<string> | null): Unavailable {
  if (modules && e.moduleKey && !modules.has(e.moduleKey)) return 'MODULE_NOT_ENABLED';
  return null;
}

/** Tenant-usable entry: active, not PLATFORM. */
export const isTenantPermission = (e: CatalogueEntry | undefined): e is CatalogueEntry =>
  !!e && e.isActive && e.channel !== 'PLATFORM';

/**
 * Calculated channel of a key set in an organization (unknown / inactive / PLATFORM-on-tenant / unselectable ignored).
 * `modules` null = do not apply module selectability (template definitions, onboarding).
 */
export function calculateChannel(
  catalogue: Catalogue,
  keys: Iterable<string>,
  modules: ReadonlySet<string> | null,
  opts: { allowPlatform?: boolean } = {},
): RoleChannel {
  const entries: ChannelEntry[] = [];
  for (const k of keys) {
    const e = catalogue.byKey.get(k);
    if (!e || !e.isActive) continue;
    if (e.channel === 'PLATFORM' && !opts.allowPlatform) continue;
    entries.push({ channel: e.channel, selectable: unavailableReason(e, modules) === null });
  }
  return channelOf(entries);
}
