import { Injectable } from '@nestjs/common';
import type { Prisma } from '../generated/prisma/client.js';
import { RequestContext } from '../common/context/request-context.js';

type PlatformTx = Pick<Prisma.TransactionClient, 'platformAuditLog'>;
const json = (v: unknown) => (v === undefined || v === null ? undefined : (v as Prisma.InputJsonValue));

/** Append-only platform audit (platform_audit_logs). Written with the caller's transaction. */
@Injectable()
export class PlatformAuditService {
  async record(
    tx: PlatformTx,
    e: {
      actorPlatformUserId?: string | null;
      action: string;
      entity: string;
      entityId?: string | null;
      tenantId?: string | null;
      before?: unknown;
      after?: unknown;
      metadata?: Record<string, unknown>;
      reason?: string | null;
    },
  ): Promise<void> {
    const c = RequestContext.get();
    await tx.platformAuditLog.create({
      data: {
        actorPlatformUserId: e.actorPlatformUserId ?? c?.platformUserId ?? null,
        action: e.action,
        entity: e.entity,
        entityId: e.entityId ?? null,
        tenantId: e.tenantId ?? null,
        requestId: c?.requestId ?? null,
        ip: c?.ip ?? null,
        userAgent: c?.userAgent ?? null,
        channel: c?.channel ?? null,
        reason: e.reason ?? null,
        before: json(e.before),
        after: json(e.after),
        metadata: json(e.metadata),
      },
    });
  }
}
