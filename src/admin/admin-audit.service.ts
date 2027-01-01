import { redactAudit } from '../common/audit/audit-redact.js';
import { Inject, Injectable } from '@nestjs/common';
import type { z } from 'zod';
import { AuditService } from '../common/audit/audit.service.js';
import type { AuthContext } from '../common/decorators/auth-context.js';
import { assertExportSize } from '../common/export/csv.js';
import { APP_CONFIG } from '../config/config.module.js';
import type { AppConfig } from '../config/config.schema.js';
import type { AdminAuditQuery } from '../contracts/admin.js';
import { type AuditLog, Prisma } from '../generated/prisma/client.js';
import { PrismaService, type Tx } from '../prisma/prisma.service.js';
import { PERM } from '../rbac/permission-keys.js';
import { scopeName, ScopeService, seesAll, type Visible } from '../rbac/scope.service.js';
import { tenantToday } from '../forms-runtime/form-runtime.service.js';

const EXPORT_CHUNK = 1000;

/**
 * Organization audit trail (S04-819, J.2 Organization #41): readable with audit.log.view, exportable only with
 * audit.log.export (sensitive). RLS keeps it to the caller's organization; the data scope of the permission applies
 * (CR-006): ORG sees every row; a subtree / OWN scope sees rows whose actor — or whose subject user (entity `user`) —
 * is in that scope. System rows (no actor, other entities) are ORG-only. Export audited `audit.exported`.
 */
@Injectable()
export class AdminAuditService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly scope: ScopeService,
    private readonly audit: AuditService,
    @Inject(APP_CONFIG) private readonly config: Pick<AppConfig, 'EXPORT_MAX_ROWS'>,
  ) {}

  private where(v: Visible, q: z.infer<typeof AdminAuditQuery>): Prisma.Sql {
    const scoped = seesAll(v)
      ? Prisma.sql`TRUE`
      : this.scope.perGrant(
          v,
          (one) => Prisma.sql`(${this.scope.sql(one, Prisma.sql`a.actor_user_id`)}
            OR (a.entity = 'user' AND ${this.scope.sqlText(one, Prisma.sql`a.entity_id`)}))`,
        );
    const like = q.action ? `${q.action.replace(/[\\%_]/g, (c) => `\\${c}`)}%` : null;
    return Prisma.sql`WHERE ${scoped}
      ${like ? Prisma.sql`AND a.action LIKE ${like}` : Prisma.empty}
      ${q.entity ? Prisma.sql`AND a.entity = ${q.entity}` : Prisma.empty}
      ${q.entityId ? Prisma.sql`AND a.entity_id = ${q.entityId}` : Prisma.empty}
      ${q.actorUserId ? Prisma.sql`AND a.actor_user_id = ${q.actorUserId}::uuid` : Prisma.empty}
      ${q.from ? Prisma.sql`AND a.created_at >= ${new Date(q.from)}` : Prisma.empty}
      ${q.to ? Prisma.sql`AND a.created_at < ${new Date(q.to)}` : Prisma.empty}`;
  }

  private async page(tx: Tx, where: Prisma.Sql, limit: number, offset: number): Promise<AuditLog[]> {
    const ids = (
      await tx.$queryRaw<{ id: string }[]>`
        SELECT a.id::text AS id FROM audit_logs a ${where}
        ORDER BY a.created_at DESC, a.id ASC LIMIT ${limit} OFFSET ${offset}`
    ).map((r) => r.id);
    const rows = ids.length ? await tx.auditLog.findMany({ where: { id: { in: ids } } }) : [];
    const byId = new Map(rows.map((r) => [r.id, r]));
    return ids.map((i) => byId.get(i)).filter((r): r is AuditLog => !!r);
  }

  private async view(tx: Tx, rows: AuditLog[]) {
    const actorIds = [...new Set(rows.map((r) => r.actorUserId).filter((x): x is string => !!x))];
    const names = new Map(
      (actorIds.length
        ? await tx.user.findMany({ where: { id: { in: actorIds } }, select: { id: true, name: true } })
        : []
      ).map((u) => [u.id, u.name]),
    );
    // settings of the policy are rules, never places: shown (review of B6d), by the paths of policy_fields
    const settings = new Set(
      rows.length ? (await tx.policyField.findMany({ select: { path: true } })).map((f) => f.path) : [],
    );
    return rows.map((r) => ({
      id: r.id,
      action: r.action,
      entity: r.entity,
      entityId: r.entityId,
      actorUserId: r.actorUserId,
      actorName: r.actorUserId ? (names.get(r.actorUserId) ?? null) : null,
      channel: r.channel,
      reason: r.reason,
      ip: r.ip,
      // P11-C83 (§4.2c): exact positions are never shown, on the screen and in the CSV, to anybody
      before: redactAudit(r.before ?? null, { settings }),
      after: redactAudit(r.after ?? null, { settings }),
      metadata: redactAudit(r.metadata ?? null, { settings }),
      createdAt: r.createdAt.toISOString(),
    }));
  }

  /** The organization's day (export file names; the UTC date is a day behind 00:00-05:30 IST). */
  async orgDay(auth: AuthContext): Promise<string> {
    return this.prisma.withTenant(auth.tenantId, (tx) => tenantToday(tx, auth.tenantId));
  }

  async list(auth: AuthContext, q: z.infer<typeof AdminAuditQuery>, opts: { export?: boolean } = {}) {
    // Export = view AND export: the narrower of the two scopes (CR-006).
    const visible = this.scope.visible(auth, opts.export ? [PERM.auditView, PERM.auditExport] : PERM.auditView);
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const where = this.where(visible, q);
      const [{ n: total } = { n: 0 }] = await tx.$queryRaw<{ n: number }[]>`
        SELECT count(*)::int AS n FROM audit_logs a ${where}`;
      if (!opts.export) {
        return { total, items: await this.view(tx, await this.page(tx, where, q.pageSize, (q.page - 1) * q.pageSize)) };
      }
      assertExportSize(total, this.config.EXPORT_MAX_ROWS);
      const rows: AuditLog[] = [];
      for (let offset = 0; offset < total; offset += EXPORT_CHUNK) {
        rows.push(...(await this.page(tx, where, EXPORT_CHUNK, offset)));
      }
      const items = await this.view(tx, rows);
      await this.audit.record(tx, {
        tenantId: auth.tenantId,
        actorUserId: auth.userId,
        action: 'audit.exported',
        entity: 'export',
        entityId: 'audit_logs',
        reason: 'CSV export of the audit trail',
        metadata: {
          sensitive: true,
          rows: items.length,
          scope: scopeName(visible),
          filters: {
            action: q.action,
            entity: q.entity,
            entityId: q.entityId,
            actorUserId: q.actorUserId,
            from: q.from,
            to: q.to,
          },
        },
      });
      return { total, items };
    });
  }
}
