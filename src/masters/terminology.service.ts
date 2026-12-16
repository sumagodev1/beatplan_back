import { Injectable } from '@nestjs/common';
import type { z } from 'zod';
import { AuditService } from '../common/audit/audit.service.js';
import type { AuthContext } from '../common/decorators/auth-context.js';
import { AppError } from '../common/errors/app-error.js';
import type { TerminologyPutRequest } from '../contracts/masters.js';
import { PrismaService, type Tx } from '../prisma/prisma.service.js';
import { TenantConfigService } from '../tenants/tenant-config.service.js';

type Labels = { en?: string; hi?: string; mr?: string };
const asLabels = (v: unknown): Labels => (v && typeof v === 'object' ? v : {});
/** Keeps only non-empty, trimmed languages. */
const clean = (l: Labels | null | undefined): Labels | null => {
  if (!l) return null;
  const out: Labels = {};
  for (const k of ['en', 'hi', 'mr'] as const) {
    const s = l[k]?.trim();
    if (s) out[k] = s.slice(0, 120);
  }
  return Object.keys(out).length ? out : null;
};

/**
 * Terminology (PHASE6_CONTRACT §1, F.3.6): the term keys are a platform catalogue (terminology_terms); organizations
 * override labels only (tenant_terminology rows, which the mobile `terminology` dataset already pulls). PUT replaces the
 * whole override set under an optimistic version (tenants.terminology_version); unknown keys are refused.
 */
@Injectable()
export class TerminologyService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly config: TenantConfigService,
  ) {}

  async get(auth: AuthContext) {
    return this.prisma.withTenant(auth.tenantId, (tx) => this.view(tx, auth.tenantId));
  }

  private async view(tx: Tx, tenantId: string) {
    const [catalogue, rows, tenant] = await Promise.all([
      tx.terminologyTerm.findMany({ where: { isActive: true }, orderBy: [{ sortOrder: 'asc' }, { key: 'asc' }] }),
      tx.tenantTerminology.findMany({ where: { deletedAt: null } }),
      tx.tenant.findUniqueOrThrow({ where: { id: tenantId }, select: { terminologyVersion: true } }),
    ]);
    const own = new Map(rows.map((r) => [r.key, asLabels(r.labels)]));
    return {
      version: tenant.terminologyVersion,
      terms: catalogue.map((t) => {
        const def = asLabels(t.labels);
        const o = own.get(t.key) ?? null;
        return {
          key: t.key,
          group: t.groupKey,
          defaultLabels: def,
          labels: o,
          effective: { en: o?.en ?? def.en, hi: o?.hi ?? def.hi, mr: o?.mr ?? def.mr },
        };
      }),
    };
  }

  /**
   * Effective terms for the signed-in person (§11.9, P6-B6) — any authenticated user of the organization.
   * Label in `lang`: override[lang] → default[lang] → override.en → default.en → key.
   */
  async mine(auth: AuthContext, lang: 'en' | 'hi' | 'mr') {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const v = await this.view(tx, auth.tenantId);
      const t = await tx.tenant.findUniqueOrThrow({ where: { id: auth.tenantId }, select: { configVersion: true } });
      const terms: Record<string, string> = {};
      const all: Record<string, Labels> = {};
      for (const x of v.terms) {
        terms[x.key] = x.labels?.[lang] ?? x.defaultLabels[lang] ?? x.labels?.en ?? x.defaultLabels.en ?? x.key;
        all[x.key] = Object.fromEntries(Object.entries(x.effective).filter(([, l]) => !!l));
      }
      return {
        language: lang,
        fallbackLanguage: 'en' as const,
        version: v.version,
        configVersion: t.configVersion,
        terms,
        labels: all,
      };
    });
  }

  async put(auth: AuthContext, input: z.output<typeof TerminologyPutRequest>) {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      await tx.$queryRaw`SELECT id FROM tenants WHERE id = ${auth.tenantId}::uuid FOR UPDATE`;
      const t = await tx.tenant.findUniqueOrThrow({
        where: { id: auth.tenantId },
        select: { terminologyVersion: true },
      });
      if (t.terminologyVersion !== input.version) {
        throw new AppError('CONFLICT', 'Terminology was changed by someone else. Reload and try again.', {
          reason: 'VERSION_CONFLICT',
          currentVersion: t.terminologyVersion,
        });
      }
      const catalogue = await tx.terminologyTerm.findMany({ where: { isActive: true }, select: { key: true } });
      const known = new Set(catalogue.map((c) => c.key));
      const unknown = Object.keys(input.terms).filter((k) => !known.has(k));
      if (unknown.length) {
        throw new AppError(
          'VALIDATION_FAILED',
          'Unknown terminology keys',
          unknown.map((k) => ({ path: `terms.${k}`, code: 'UNKNOWN_TERM' })),
        );
      }
      const rows = await tx.tenantTerminology.findMany();
      const byKey = new Map(rows.map((r) => [r.key, r]));
      const now = new Date();
      const before: Record<string, Labels> = {};
      const after: Record<string, Labels> = {};
      let changes = 0;
      for (const key of known) {
        const want = clean(input.terms[key]);
        const cur = byKey.get(key);
        const live = cur && !cur.deletedAt ? asLabels(cur.labels) : null;
        if (JSON.stringify(live) === JSON.stringify(want)) continue;
        changes++;
        if (live) before[key] = live;
        if (want) after[key] = want;
        if (want && cur) {
          await tx.tenantTerminology.update({
            where: { id: cur.id },
            data: { labels: want, deletedAt: null, version: { increment: 1 }, updatedAt: now },
          });
        } else if (want) {
          await tx.tenantTerminology.create({ data: { tenantId: auth.tenantId, key, labels: want, updatedAt: now } });
        } else if (cur) {
          await tx.tenantTerminology.update({
            where: { id: cur.id },
            data: { deletedAt: now, version: { increment: 1 }, updatedAt: now },
          });
        }
      }
      if (changes) {
        await tx.tenant.update({ where: { id: auth.tenantId }, data: { terminologyVersion: { increment: 1 } } });
        await this.audit.record(tx, {
          tenantId: auth.tenantId,
          actorUserId: auth.userId,
          action: 'terminology.updated',
          entity: 'tenant',
          entityId: auth.tenantId,
          before,
          after,
          reason: input.reason,
        });
        await this.config.bump(tx, auth.tenantId, {
          changeType: 'terminology.updated',
          reason: input.reason,
          actor: { type: 'TENANT_USER', id: auth.userId },
        });
      }
      return this.view(tx, auth.tenantId);
    });
  }
}
