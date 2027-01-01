import { type ExportJob, type ExportJobSubject, Prisma } from '../../generated/prisma/client.js';
import type { Tx } from '../../prisma/prisma.service.js';
import type { EntitlementService } from '../../saas/entitlement.service.js';
import { LIMIT_KEYS } from '../../saas/entitlements.js';
import { exportRowsThisMonth } from '../../saas/usage.js';
import { type ExportFileRef, type ExportJobRef, type ExportOrder, withBits } from './source.js';
import type { ExportColumn } from './table.js';

export const EXPORT_PURPOSE = 'EXPORT';
export const EXPORT_PARENT = 'export_job';
/** At once (§6.2): per person, per organization. */
export const RUNNING_PER_PERSON = 1;
export const RUNNING_PER_ORG = 2;
export const WAITING_PER_PERSON = 10;
/** Above this many rows the report's own order is used. */
export const DEFAULT_ORDER_ROWS = 50_000;

/** `export_jobs.definition`: everything the file is made from, copied at the request. */
export type StoredDefinition = {
  definition: unknown;
  title: string;
  columns: ExportColumn[];
  info: { label: string; value: string }[];
  timeZone: string;
  dateFormat: string;
  /** Missing in jobs from before the PDF format */
  timeFormat?: string;
  organization?: string;
  person?: string;
  orderApplied: ExportOrder;
};

export const storedOf = (j: Pick<ExportJob, 'definition'>) => j.definition as unknown as StoredDefinition;
export const refOf = (j: ExportJob): ExportJobRef<unknown> => ({
  id: j.id,
  attempt: j.attempt,
  definition: storedOf(j).definition,
  locale: j.locale ?? 'en',
});

/** The finished file of a job, for the access rule of its source; null = nobody knows whose records are in it. */
export function fileRefOf(j: ExportJob, s: ExportJobSubject | null): ExportFileRef<unknown> | null {
  if (!s || !j.scopeType || !j.startedAt) return null;
  const { userIds, customerIds, nodeIds } = s;
  const subjects = withBits({ userIds, customerIds, nodeIds }, s.openBits);
  // bits that do not match the lists: whose records are in it with which openings is not known
  if (!subjects) return null;
  return {
    ...refOf(j),
    subjects,
    hashed: s.scopeHash !== null,
    scopeType: j.scopeType,
    startedAt: j.startedAt,
  };
}

/** One at a time per organization: who may start, wait, and what is left of the monthly rows. */
export async function lockExports(tx: Tx, tenantId: string): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`exports:${tenantId}`}, 0))`;
}

/** Rows of jobs that wait or run (their count at the request): taken from the monthly limit until they end. */
export async function reservedRows(tx: Tx, exceptJob?: string): Promise<number> {
  const where: Prisma.ExportJobWhereInput = {
    source: { not: Prisma.DbNull },
    status: { in: ['QUEUED', 'RUNNING'] },
    ...(exceptJob ? { id: { not: exceptJob } } : {}),
  };
  const r = await tx.exportJob.aggregate({ where, _sum: { totalRows: true } });
  return r._sum.totalRows ?? 0;
}

/** Rows of this month (finished exports and the ones that wait or run) and the limit; null = unlimited. */
export async function exportQuota(tx: Tx, entitlements: EntitlementService, tenantId: string, exceptJob?: string) {
  const tenant = await tx.tenant.findUniqueOrThrow({ where: { id: tenantId } });
  const limits = (await entitlements.snapshot(tenant)).entitlements.limits;
  const limit = limits[LIMIT_KEYS.exportRowsPerMonth];
  return {
    used: (await exportRowsThisMonth(tx)) + (await reservedRows(tx, exceptJob)),
    // a missing limit is no grant (0), null is unlimited
    limit: limit === undefined ? 0 : limit,
  };
}

/** The file goes, the row stays for the history. The object is deleted by files.maintenance. */
export async function dropFile(tx: Tx, j: Pick<ExportJob, 'id' | 'fileId'>, reason: string): Promise<void> {
  const now = new Date();
  await tx.exportJob.updateMany({ where: { id: j.id, status: 'READY' }, data: { status: 'EXPIRED', reason } });
  await tx.exportJobSubject.deleteMany({ where: { jobId: j.id } });
  if (j.fileId)
    await tx.fileMetadata.updateMany({ where: { id: j.fileId }, data: { status: 'DELETED', deletedAt: now } });
}

/**
 * Finished files the organization, or one person of it, may not have any more; the objects go with files.maintenance.
 * The caller has changed the person or the organization in this transaction. A job that is just being finished either
 * has the lock first, and its file is found here, or waits for it and then reads what was changed (the runner).
 */
export async function dropFilesOf(tx: Tx, tenantId: string, reason: string, createdBy?: string): Promise<number> {
  await lockExports(tx, tenantId);
  const jobs = await tx.exportJob.findMany({
    where: { status: 'READY', source: { not: Prisma.DbNull }, ...(createdBy ? { createdBy } : {}) },
    select: { id: true, fileId: true },
  });
  if (!jobs.length) return 0;
  const id = { in: jobs.map((j) => j.id) };
  await tx.exportJob.updateMany({ where: { id, status: 'READY' }, data: { status: 'EXPIRED', reason } });
  await tx.exportJobSubject.deleteMany({ where: { jobId: id } });
  await tx.fileMetadata.updateMany({
    where: { id: { in: jobs.flatMap((j) => j.fileId ?? []) } },
    data: { status: 'DELETED', deletedAt: new Date() },
  });
  return jobs.length;
}

/** After the retention of the file: the row stays as EXPIRED, what was collected for the access check goes. */
export async function expireExports(tx: Tx, tenantId: string, now: Date): Promise<number> {
  // the lock first, as everywhere: a deactivation that drops the same files takes the rows in another order
  await lockExports(tx, tenantId);
  const rows = await tx.exportJob.findMany({
    where: { status: 'READY', expiresAt: { lte: now } },
    select: { id: true },
    take: 5000,
  });
  const ids = rows.map((r) => r.id);
  await tx.exportJobSubject.deleteMany({ where: { jobId: { in: ids } } });
  await tx.exportJob.updateMany({ where: { id: { in: ids } }, data: { status: 'EXPIRED', reason: 'EXPIRED' } });
  // the lists of the synchronous CSV files (P11-B215) go with their files
  await tx.$executeRaw`
    DELETE FROM export_job_subjects s USING export_jobs j
     WHERE j.id = s.job_id AND j.source IS NULL
       AND NOT EXISTS (SELECT 1 FROM file_metadata f
                        WHERE f.parent_type = ${EXPORT_PARENT} AND f.parent_id = s.job_id AND f.status <> 'DELETED')`;
  return ids.length;
}

/** Objects of attempts that did not finish: files.maintenance deletes them. */
export async function dropObjects(tx: Tx, jobId: string): Promise<void> {
  await tx.fileMetadata.updateMany({
    where: { parentType: EXPORT_PARENT, parentId: jobId, status: 'PENDING_UPLOAD' },
    data: { status: 'DELETED', deletedAt: new Date() },
  });
}
