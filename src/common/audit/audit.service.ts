import { Injectable } from '@nestjs/common';
import type { Prisma } from '../../generated/prisma/client.js';
import type { Tx } from '../../prisma/prisma.service.js';
import { RequestContext } from '../context/request-context.js';

export type AuditEntry = {
  tenantId: string;
  actorUserId?: string | null;
  action: string;
  entity: string;
  entityId?: string | null;
  before?: unknown;
  after?: unknown;
  metadata?: Record<string, unknown>;
};

const json = (v: unknown) => (v === undefined || v === null ? undefined : (v as Prisma.InputJsonValue));

/** Writes audit rows with the caller's transaction so audit and business change are atomic. */
@Injectable()
export class AuditService {
  async record(tx: Tx, e: AuditEntry): Promise<void> {
    await tx.auditLog.create({
      data: {
        tenantId: e.tenantId,
        actorUserId: e.actorUserId ?? null,
        action: e.action,
        entity: e.entity,
        entityId: e.entityId ?? null,
        requestId: RequestContext.get()?.requestId ?? null,
        before: json(e.before),
        after: json(e.after),
        metadata: json(e.metadata),
      },
    });
  }
}
