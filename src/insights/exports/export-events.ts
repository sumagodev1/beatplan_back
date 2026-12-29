import { Injectable } from '@nestjs/common';
import { AuditService } from '../../common/audit/audit.service.js';
import { OutboxService } from '../../common/outbox/outbox.service.js';
import type { ExportJob } from '../../generated/prisma/client.js';
import type { Tx } from '../../prisma/prisma.service.js';
import { storedOf } from './export-job.js';

const ENDS: Record<string, string> = { READY: 'completed', FAILED: 'failed', CANCELLED: 'cancelled' };

/** Audit (PHASE11_CONTRACT §6.8) and notification (§6.7) of an export. */
@Injectable()
export class ExportEvents {
  constructor(
    private readonly audit: AuditService,
    private readonly outbox: OutboxService,
  ) {}

  private facts(j: ExportJob): Record<string, unknown> {
    return { kind: j.kind, source: j.source, filters: j.filters, format: j.format, scopeType: j.scopeType };
  }

  private write(
    tx: Tx,
    who: { tenantId: string; userId: string },
    what: string,
    id: string | null,
    metadata: Record<string, unknown>,
  ) {
    return this.audit.record(tx, {
      tenantId: who.tenantId,
      actorUserId: who.userId,
      action: `report.export_${what}`,
      entity: 'export_job',
      entityId: id,
      metadata,
    });
  }

  requested(tx: Tx, j: ExportJob, scopeType: string, repeatOf?: string): Promise<void> {
    const metadata = { ...this.facts(j), scopeType, rows: j.totalRows, ...(repeatOf ? { repeatOf } : {}) };
    return this.write(tx, { tenantId: j.tenantId, userId: j.createdBy }, 'requested', j.id, metadata);
  }

  downloaded(tx: Tx, j: ExportJob): Promise<void> {
    const metadata = { ...this.facts(j), rows: j.rowCount };
    return this.write(tx, { tenantId: j.tenantId, userId: j.createdBy }, 'downloaded', j.id, metadata);
  }

  /** Refused at the request (no job yet) or at the download. */
  denied(
    tx: Tx,
    who: { tenantId: string; userId: string },
    at: 'REQUEST' | 'DOWNLOAD',
    code: string,
    of: ExportJob | { kind: string; source: unknown; format: string },
  ): Promise<void> {
    const known = 'id' in of ? this.facts(of) : { ...of };
    return this.write(tx, who, 'denied', 'id' in of ? of.id : null, { ...known, at, code });
  }

  /** In the transaction that ends the job. The message has the name and the job, never a link to the file. */
  async closed(tx: Tx, j: ExportJob): Promise<void> {
    const what = ENDS[j.status];
    if (!what) return;
    const metadata =
      j.status === 'READY'
        ? { ...this.facts(j), rows: j.rowCount, sizeBytes: Number(j.sizeBytes ?? 0) }
        : { ...this.facts(j), reason: j.reason };
    await this.write(tx, { tenantId: j.tenantId, userId: j.createdBy }, what, j.id, metadata);
    if (j.reason === 'BY_USER') return;
    await this.outbox.enqueue(tx, {
      tenantId: j.tenantId,
      aggregateType: 'export_job',
      aggregateId: j.id,
      eventType: 'notification.requested',
      payload: {
        templateKey: j.status === 'READY' ? 'export.ready' : 'export.failed',
        recipients: [j.createdBy],
        data: { report: storedOf(j).title, jobId: j.id },
      },
    });
  }
}
