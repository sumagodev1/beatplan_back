import { Inject, Injectable } from '@nestjs/common';
import { z } from 'zod';
import { SecretBox } from '../common/crypto/secret-box.js';
import { dayToDate, todayIn } from '../common/dates.js';
import { AppError, invalid } from '../common/errors/app-error.js';
import { APP_CONFIG } from '../config/config.module.js';
import type { AppConfig } from '../config/config.schema.js';
import type { MapSettingsUpdate, TenantMapSettingsUpdate } from '../contracts/maps.js';
import type { Prisma, TenantMapSettings as TenantRow } from '../generated/prisma/client.js';
import { PlatformAuditService } from '../platform/platform-audit.service.js';
import { PrismaService, type Tx } from '../prisma/prisma.service.js';

const SETTING_KEY = 'maps.default';
const LOCK = 'platform-map-settings';
const Stored = z.object({
  webKeySealed: z.string().nullable().default(null),
  webKeyLast4: z.string().nullable().default(null),
  roadsKeySealed: z.string().nullable().default(null),
  roadsKeyLast4: z.string().nullable().default(null),
  region: z.string().default('IN'),
  roadsDailyLimit: z.number().int().default(200),
});
type Keys = Pick<z.infer<typeof Stored>, 'webKeySealed' | 'webKeyLast4' | 'roadsKeySealed' | 'roadsKeyLast4'>;
type KeyInput = { webKey?: string | null | undefined; roadsKey?: string | null | undefined };
type Db = Pick<Prisma.TransactionClient, 'platformSetting'>;

export type EffectiveMaps = {
  webKey: string | null;
  roadsKey: string | null;
  region: string;
  roadsEnabled: boolean;
  dailyLimit: number;
  /** Google's last word about exactly this Roads key; another key starts without it */
  problem: { code: string; at: Date } | null;
};

const conflict = (currentVersion: number) =>
  new AppError(
    'CONFLICT',
    'The settings were changed by someone else. Reload and try again.',
    { reason: 'VERSION_CONFLICT', currentVersion },
    { retryable: true },
  );

/**
 * Map keys: one platform default and optional own keys per organization. Keys are sealed at rest and write-only: every
 * answer and audit row carries the last four characters at most. The roads key never leaves the server.
 */
@Injectable()
export class MapSettingsService {
  private readonly box: SecretBox;
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: PlatformAuditService,
    @Inject(APP_CONFIG) config: AppConfig,
  ) {
    this.box = new SecretBox(config.MAP_KEYS_SECRET ?? `map-keys:${config.JWT_ACCESS_SECRET}`);
  }

  private open(sealed: string | null): string | null {
    if (!sealed) return null;
    try {
      return this.box.open(sealed);
    } catch {
      return null; // the server secret changed: the key has to be entered again
    }
  }

  private state(sealed: string | null, last4: string | null) {
    return { set: !!sealed, last4, readable: !sealed || this.open(sealed) !== null };
  }

  private sealed(input: KeyInput): Partial<Keys> {
    const one = (k: string | null) => ({ s: k ? this.box.seal(k) : null, l: k ? k.slice(-4) : null });
    const out: Partial<Keys> = {};
    if (input.webKey !== undefined) {
      const { s, l } = one(input.webKey);
      Object.assign(out, { webKeySealed: s, webKeyLast4: l });
    }
    if (input.roadsKey !== undefined) {
      const { s, l } = one(input.roadsKey);
      Object.assign(out, { roadsKeySealed: s, roadsKeyLast4: l });
    }
    return out;
  }

  /** Everybody can read the browser key in the page: it must never be the server's key. */
  private assertDifferent(web: string | null, roads: string | null) {
    if (web && web === roads)
      throw invalid('The browser key and the Roads key must be two different keys', [
        { path: 'roadsKey', code: 'SAME_KEY' },
      ]);
  }

  private auditView(k: Keys) {
    return { webKeyLast4: k.webKeyLast4, roadsKeyLast4: k.roadsKeyLast4 };
  }

  // ── platform default ──
  private async defaults(db: Db) {
    const row = await db.platformSetting.findUnique({ where: { key: SETTING_KEY } });
    const r = Stored.safeParse(row?.value ?? {});
    return { row, value: r.success ? r.data : Stored.parse({}) };
  }

  async platform() {
    const { row, value: v } = await this.defaults(this.prisma.client);
    return {
      version: row?.version ?? 0,
      webKey: this.state(v.webKeySealed, v.webKeyLast4),
      roadsKey: this.state(v.roadsKeySealed, v.roadsKeyLast4),
      region: v.region,
      roadsDailyLimit: v.roadsDailyLimit,
      updatedAt: row?.updatedAt.toISOString() ?? null,
    };
  }

  async updatePlatform(input: z.infer<typeof MapSettingsUpdate>, actorId: string) {
    await this.assertNotOwnedElsewhere(input);
    await this.prisma.client.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${LOCK}, 0))`;
      const { row, value: before } = await this.defaults(tx);
      if ((row?.version ?? 0) !== input.version) throw conflict(row?.version ?? 0);
      const after = {
        ...before,
        ...this.sealed(input),
        ...(input.region ? { region: input.region } : {}),
        ...(input.roadsDailyLimit ? { roadsDailyLimit: input.roadsDailyLimit } : {}),
      };
      this.assertDifferent(this.open(after.webKeySealed), this.open(after.roadsKeySealed));
      if (row)
        await tx.platformSetting.update({
          where: { key: SETTING_KEY },
          data: { value: after, version: { increment: 1 }, updatedBy: actorId },
        });
      else
        await tx.platformSetting.create({ data: { key: SETTING_KEY, value: after, version: 1, updatedBy: actorId } });
      const view = (v: typeof before) => ({
        ...this.auditView(v),
        region: v.region,
        roadsDailyLimit: v.roadsDailyLimit,
      });
      await this.audit.record(tx, {
        actorPlatformUserId: actorId,
        action: 'platform.map_settings.updated',
        entity: 'map_settings',
        entityId: SETTING_KEY,
        before: view(before),
        after: view(after),
        reason: input.reason,
      });
    });
    return this.platform();
  }

  // ── one organization ──
  private resolved(d: z.infer<typeof Stored>, t: TenantRow | null): EffectiveMaps {
    // an own key that is set but unreadable never falls back silently to the default one
    const pick = (own: string | null | undefined, def: string | null) => (own ? this.open(own) : this.open(def));
    const roadsKey = pick(t?.roadsKeySealed, d.roadsKeySealed);
    const same = !!roadsKey && roadsKey.slice(-4) === t?.roadsProblemKeyLast4;
    return {
      webKey: pick(t?.webKeySealed, d.webKeySealed),
      roadsKey,
      problem: same && t.roadsProblem && t.roadsProblemAt ? { code: t.roadsProblem, at: t.roadsProblemAt } : null,
      region: d.region,
      roadsEnabled: t?.roadsEnabled ?? false,
      dailyLimit: t?.roadsDailyLimit ?? d.roadsDailyLimit,
    };
  }

  /** Equal keys (a default key changed meanwhile): neither is used, so the server's key never reaches a browser. */
  private effective(d: z.infer<typeof Stored>, t: TenantRow | null): EffectiveMaps {
    const e = this.resolved(d, t);
    return e.webKey && e.webKey === e.roadsKey ? { ...e, webKey: null, roadsKey: null } : e;
  }

  /** A new default key may not be the other key of an organization (each row under its own RLS). */
  private async assertNotOwnedElsewhere(input: KeyInput) {
    if (!input.webKey && !input.roadsKey) return;
    for (const { id } of await this.prisma.client.tenant.findMany({ select: { id: true } })) {
      const t = await this.prisma.withTenant(id, (tx) => tx.tenantMapSettings.findUnique({ where: { tenantId: id } }));
      if (!t) continue;
      if (input.roadsKey) this.assertDifferent(this.open(t.webKeySealed), input.roadsKey);
      if (input.webKey) this.assertDifferent(input.webKey, this.open(t.roadsKeySealed));
    }
  }

  /** Inside a transaction of the organization. */
  async effectiveFor(tx: Tx, tenantId: string): Promise<EffectiveMaps> {
    const row = await tx.tenantMapSettings.findUnique({ where: { tenantId } });
    return this.effective((await this.defaults(tx)).value, row);
  }

  /** Raw SQL: neither `version` nor `updated_at` (the Super Admin's own changes) moves. */
  async setProblem(tx: Tx, tenantId: string, code: 'KEY_REFUSED' | 'QUOTA' | null, key: string): Promise<void> {
    await tx.$executeRaw`
      UPDATE tenant_map_settings SET roads_problem = ${code}, roads_problem_at = ${code ? new Date() : null}::timestamptz,
        roads_problem_key_last4 = ${code ? key.slice(-4) : null}
      WHERE tenant_id = ${tenantId}::uuid AND (${code}::text IS NOT NULL OR roads_problem IS NOT NULL)`;
  }

  /** What the signed-in web client needs to draw a map; says nothing about whose key it is. */
  async webConfig(tenantId: string) {
    const e = await this.prisma.withTenant(tenantId, (tx) => this.effectiveFor(tx, tenantId));
    return { provider: e.webKey ? ('GOOGLE' as const) : ('NONE' as const), webKey: e.webKey, region: e.region };
  }

  private async tenantOr404(tenantId: string) {
    const t = await this.prisma.client.tenant.findUnique({ where: { id: tenantId }, select: { timezone: true } });
    if (!t) throw new AppError('NOT_FOUND', 'Organization not found');
    return t;
  }

  async tenant(tenantId: string) {
    const { timezone } = await this.tenantOr404(tenantId);
    return this.prisma.withTenant(tenantId, async (tx) => {
      const row = await tx.tenantMapSettings.findUnique({ where: { tenantId } });
      const d = (await this.defaults(tx)).value;
      const used = await tx.roadUsageDaily.findUnique({
        where: { tenantId_date: { tenantId, date: dayToDate(todayIn(timezone)) } },
      });
      const { problem } = this.effective(d, row);
      const source = (own: string | null | undefined, def: string | null) =>
        own ? ('OWN' as const) : def ? ('DEFAULT' as const) : ('NONE' as const);
      return {
        version: row?.version ?? 0,
        webKey: this.state(row?.webKeySealed ?? null, row?.webKeyLast4 ?? null),
        roadsKey: this.state(row?.roadsKeySealed ?? null, row?.roadsKeyLast4 ?? null),
        webKeySource: source(row?.webKeySealed, d.webKeySealed),
        roadsKeySource: source(row?.roadsKeySealed, d.roadsKeySealed),
        roadsEnabled: row?.roadsEnabled ?? false,
        roadsDailyLimit: row?.roadsDailyLimit ?? null,
        effectiveDailyLimit: row?.roadsDailyLimit ?? d.roadsDailyLimit,
        roadsRequestsToday: used?.requests ?? 0,
        roadsProblem: (problem?.code ?? null) as 'KEY_REFUSED' | 'QUOTA' | null,
        roadsProblemAt: problem?.at.toISOString() ?? null,
        updatedAt: row?.updatedAt.toISOString() ?? null,
      };
    });
  }

  async updateTenant(tenantId: string, input: z.infer<typeof TenantMapSettingsUpdate>, actorId: string) {
    await this.tenantOr404(tenantId);
    await this.prisma.withTenant(tenantId, async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`${LOCK}:${tenantId}`}, 0))`;
      const before = await tx.tenantMapSettings.findUnique({ where: { tenantId } });
      if ((before?.version ?? 0) !== input.version) throw conflict(before?.version ?? 0);
      const data = {
        ...this.sealed(input),
        ...(input.roadsEnabled !== undefined ? { roadsEnabled: input.roadsEnabled } : {}),
        ...(input.roadsDailyLimit !== undefined ? { roadsDailyLimit: input.roadsDailyLimit } : {}),
        // whatever was changed: the next run tries again
        roadsProblem: null,
        roadsProblemAt: null,
        roadsProblemKeyLast4: null,
        updatedBy: actorId,
      };
      const after = before
        ? await tx.tenantMapSettings.update({ where: { tenantId }, data: { ...data, version: { increment: 1 } } })
        : await tx.tenantMapSettings.create({ data: { tenantId, ...data } });
      const d = (await this.defaults(tx)).value;
      const e = this.resolved(d, after);
      this.assertDifferent(e.webKey, e.roadsKey);
      // also against the default keys this organization does not use: every page shows the browser key
      if (input.webKey) this.assertDifferent(input.webKey, this.open(d.roadsKeySealed));
      if (input.roadsKey) this.assertDifferent(this.open(d.webKeySealed), input.roadsKey);
      if (input.roadsEnabled && !(e.roadsKey && e.webKey))
        throw invalid('Google Roads needs a Roads key and a browser map key', [
          { path: 'roadsEnabled', code: 'KEY_REQUIRED' },
        ]);
      if (!(after.roadsEnabled && e.roadsKey && e.webKey)) await tx.roadPath.deleteMany({ where: { tenantId } });
      const view = (r: TenantRow | null) =>
        r && { ...this.auditView(r), roadsEnabled: r.roadsEnabled, roadsDailyLimit: r.roadsDailyLimit };
      await this.audit.record(tx, {
        actorPlatformUserId: actorId,
        action: 'platform.tenant.map_settings_updated',
        entity: 'map_settings',
        entityId: tenantId,
        tenantId,
        before: view(before),
        after: view(after),
        reason: input.reason,
      });
    });
    return this.tenant(tenantId);
  }
}
