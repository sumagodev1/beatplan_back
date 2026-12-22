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
  /** Mandatory for admin actions (revoke, suspend, …) */
  reason?: string | null;
};

const json = (v: unknown) => (v === undefined || v === null ? undefined : (v as Prisma.InputJsonValue));

/**
 * Writes audit rows with the caller's transaction so audit and business change are atomic. Request context (ip, user
 * agent, device id, channel, request id) is filled from the AsyncLocalStorage store.
 */
@Injectable()
export class AuditService {
  async record(tx: Tx, e: AuditEntry): Promise<void> {
    await tx.auditLog.create({ data: auditRow(e) });
  }

  /** Many entries in one statement (set-based jobs). */
  async recordMany(tx: Tx, list: readonly AuditEntry[]): Promise<void> {
    if (list.length) await tx.auditLog.createMany({ data: list.map(auditRow) });
  }
}

function auditRow(e: AuditEntry) {
  const c = RequestContext.get();
  // device_id = the VERIFIED device (DeviceGuard / registration); the raw X-Device-Id header is client-asserted, so
  // it is kept only as metadata.clientDeviceId.
  const metadata = c?.deviceKey !== undefined ? { ...(e.metadata ?? {}), clientDeviceId: c.deviceKey } : e.metadata;
  return {
    tenantId: e.tenantId,
    actorUserId: e.actorUserId ?? null,
    action: e.action,
    entity: e.entity,
    entityId: e.entityId ?? null,
    requestId: c?.requestId ?? null,
    ip: c?.ip ?? null,
    userAgent: c?.userAgent ?? null,
    deviceId: c?.devicePk ?? null,
    channel: c?.channel ?? null,
    reason: e.reason ?? null,
    before: json(e.before),
    after: json(e.after),
    metadata: json(metadata),
  };
}
