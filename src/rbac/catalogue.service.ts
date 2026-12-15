import { Injectable } from '@nestjs/common';
import type { LanguageLabels } from '../contracts/common.js';
import { PrismaService } from '../prisma/prisma.service.js';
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
  private cached: { at: number; value: Promise<Catalogue> } | null = null;

  constructor(private readonly prisma: PrismaService) {}

  load(): Promise<Catalogue> {
    const now = Date.now();
    if (this.cached && now - this.cached.at < CACHE_MS) return this.cached.value;
    const value = this.read();
    this.cached = { at: now, value };
    value.catch(() => {
      if (this.cached?.value === value) this.cached = null;
    });
    return value;
  }

  /** Drops the in-memory copy (tests / catalogue release). */
  invalidate(): void {
    this.cached = null;
  }

  private async read(): Promise<Catalogue> {
    const [groups, rows] = await Promise.all([
      this.prisma.client.permissionGroup.findMany({ orderBy: [{ sortOrder: 'asc' }, { key: 'asc' }] }),
      this.prisma.client.permissionCatalogue.findMany({ orderBy: [{ sortOrder: 'asc' }, { key: 'asc' }] }),
    ]);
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
