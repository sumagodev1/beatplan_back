import { Injectable } from '@nestjs/common';
import type { z } from 'zod';
import type { PlatformAuditQuery, SecurityEventQuery } from '../contracts/support.js';
import { addDays, dayToDate } from '../common/dates.js';
import { assertExportSize } from '../common/export/csv.js';
import type { Prisma } from '../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.service.js';

const range = (from?: string, to?: string) =>
  from || to
    ? { createdAt: { ...(from ? { gte: dayToDate(from) } : {}), ...(to ? { lt: dayToDate(addDays(to, 1)) } : {}) } }
    : {};

/** Platform audit log (SA-12) and platform security events (SA-12 / SA-13), filtered and paged, newest first. */
@Injectable()
export class PlatformLogsService {
  constructor(private readonly prisma: PrismaService) {}

  private async names(ids: (string | null)[]) {
    const unique = [...new Set(ids.filter((x): x is string => !!x))];
    if (!unique.length) return new Map<string, string>();
    const rows = await this.prisma.client.platformUser.findMany({
      where: { id: { in: unique } },
      select: { id: true, fullName: true },
    });
    return new Map(rows.map((u) => [u.id, u.fullName]));
  }

  /** `exportMax` (close-out E8): every matching row; more than that → 400 VALIDATION_FAILED TOO_MANY_ROWS. */
  async audit(q: z.infer<typeof PlatformAuditQuery>, entities?: string[], opts: { exportMax?: number } = {}) {
    const where: Prisma.PlatformAuditLogWhereInput = {
      ...(q.action ? { action: { startsWith: q.action } } : {}),
      ...(entities ? { entity: { in: entities } } : q.entity ? { entity: q.entity } : {}),
      ...(q.entityId ? { entityId: q.entityId } : {}),
      ...(q.tenantId ? { tenantId: q.tenantId } : {}),
      ...(q.actorPlatformUserId ? { actorPlatformUserId: q.actorPlatformUserId } : {}),
      ...range(q.from, q.to),
    };
    const total = await this.prisma.client.platformAuditLog.count({ where });
    if (opts.exportMax !== undefined) assertExportSize(total, opts.exportMax);
    const rows = await this.prisma.client.platformAuditLog.findMany({
      where,
      orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
      ...(opts.exportMax !== undefined ? {} : { skip: (q.page - 1) * q.pageSize, take: q.pageSize }),
    });
    const names = await this.names(rows.map((r) => r.actorPlatformUserId));
    return {
      total,
      items: rows.map((r) => ({
        id: r.id,
        actorPlatformUserId: r.actorPlatformUserId,
        actorName: r.actorPlatformUserId ? (names.get(r.actorPlatformUserId) ?? null) : null,
        action: r.action,
        entity: r.entity,
        entityId: r.entityId,
        tenantId: r.tenantId,
        requestId: r.requestId,
        ip: r.ip,
        reason: r.reason,
        before: r.before ?? null,
        after: r.after ?? null,
        metadata: r.metadata ?? null,
        createdAt: r.createdAt.toISOString(),
      })),
    };
  }

  async securityEvents(q: z.infer<typeof SecurityEventQuery>) {
    const where: Prisma.PlatformSecurityEventWhereInput = {
      ...(q.type ? { type: q.type } : {}),
      ...(q.platformUserId ? { platformUserId: q.platformUserId } : {}),
      ...range(q.from, q.to),
    };
    const [rows, total] = await Promise.all([
      this.prisma.client.platformSecurityEvent.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip: (q.page - 1) * q.pageSize,
        take: q.pageSize,
      }),
      this.prisma.client.platformSecurityEvent.count({ where }),
    ]);
    const names = await this.names(rows.map((r) => r.platformUserId));
    return {
      total,
      items: rows.map((r) => ({
        id: r.id,
        platformUserId: r.platformUserId,
        platformUserName: r.platformUserId ? (names.get(r.platformUserId) ?? null) : null,
        type: r.type,
        ip: r.ip,
        metadata: r.metadata ?? null,
        createdAt: r.createdAt.toISOString(),
      })),
    };
  }
}
