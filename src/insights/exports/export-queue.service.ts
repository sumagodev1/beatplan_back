import { Inject, Injectable } from '@nestjs/common';
import type { AuthContext } from '../../common/decorators/auth-context.js';
import { todayIn } from '../../common/dates.js';
import { AppError } from '../../common/errors/app-error.js';
import { isStatementTimeout } from '../../common/prisma-errors.js';
import { assertExportSize } from '../../common/export/csv.js';
import { APP_CONFIG } from '../../config/config.module.js';
import type { AppConfig } from '../../config/config.schema.js';
import { DOWNLOAD_TTL_S } from '../../files/files.service.js';
import { FileStorageAdapter, type SignedUrl } from '../../files/storage.adapter.js';
import { type ExportJob, Prisma } from '../../generated/prisma/client.js';
import { ORG_SETTINGS_DEFAULTS } from '../../org-setup/org-defaults.js';
import { PrismaService, type Tx } from '../../prisma/prisma.service.js';
import { EntitlementService } from '../../saas/entitlement.service.js';
import { LIMIT_KEYS } from '../../saas/entitlements.js';
import { ExportAccessService, refusal } from './export-access.js';
import { ExportEvents } from './export-events.js';
import {
  DEFAULT_ORDER_ROWS,
  dropFile,
  dropObjects,
  exportQuota,
  fileRefOf,
  lockExports,
  storedOf,
  type StoredDefinition,
  WAITING_PER_PERSON,
} from './export-job.js';
import { ExportRunner } from './export-runner.js';
import { narrowerLine } from './narrower.js';
import { type ExportSource, ExportSources } from './source.js';
import { exportFileName } from './table.js';
import { type ExportFormat, maxRowsOf, writerOf } from './writers.js';

/** Longest time a request waits for the exact number of rows. */
const COUNT_TIMEOUT_MS = 5_000;

export type ExportRequest = {
  /** Registered source */
  kind: string;
  /** What is exported, as the source understands it (a report code, a view, a query); stored for "Create it again" */
  source: Prisma.InputJsonObject;
  format: ExportFormat;
  locale: string;
  /** "Create it again": the job it is made from (audit) */
  repeatOf?: string;
};

/**
 * Exports as jobs (PHASE11_CONTRACT §6): request with limits and monthly quota, my list, cancel, download. Every method
 * works on the jobs of the caller only. Each request and each download asks the source's access rule again.
 */
@Injectable()
export class ExportQueue {
  constructor(
    private readonly prisma: PrismaService,
    private readonly sources: ExportSources,
    private readonly access: ExportAccessService,
    private readonly runner: ExportRunner,
    private readonly storage: FileStorageAdapter,
    private readonly entitlements: EntitlementService,
    private readonly events: ExportEvents,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  private source(kind: string): ExportSource {
    const s = this.sources.get(kind);
    if (!s) throw new AppError('NOT_FOUND', 'There is no such export');
    return s;
  }

  async request(auth: AuthContext, input: ExportRequest) {
    const writer = writerOf(input.format);
    const source = this.source(input.kind);
    const p = await this.prisma.withTenant(auth.tenantId, async (tx) => {
      // answered after the commit, so the refusal stays in the audit
      const no = async (r: Parameters<typeof refusal>[0]) => {
        const { kind, source: asked, format } = input;
        await this.events.denied(tx, auth, 'REQUEST', r.code, { kind, source: asked, format });
        return refusal(r);
      };
      // person, organization, plan; then the definition is read, which names the keys and modules that are asked next
      const viewer = await this.access.viewer(tx, auth.tenantId, auth.userId);
      if ('code' in viewer) return no(viewer);
      const prepared = await this.access.as(viewer, () => source.prepare(tx, viewer, input.source, input.locale));
      const c = await this.access.check(tx, auth.userId, auth.tenantId, source, prepared.definition);
      if (!c.allowed) return no(c);
      // P11-C84: said in the job when the file can hold fewer records than the screen (again when it is made)
      const narrow = await this.access.as(c.viewer, async () => source.narrower(tx, c.viewer, prepared.definition));
      const info = [...(prepared.info ?? []), ...(narrow ? [narrowerLine(input.locale)] : [])];
      return { prepared: { ...prepared, info }, grant: c.grant, formats: await this.formats(tx, auth) };
    });
    if (p instanceof AppError) throw p;
    const { rows, estimated } = await this.count(auth.tenantId, source.countQuery(p.grant, p.prepared.definition));
    assertExportSize(rows, maxRowsOf(writer, this.config));

    const stored: StoredDefinition = {
      definition: p.prepared.definition,
      title: p.prepared.title,
      columns: p.prepared.columns,
      info: p.prepared.info ?? [],
      ...p.formats,
      orderApplied: rows > DEFAULT_ORDER_ROWS ? 'DEFAULT' : 'REQUESTED',
    };
    const job = await this.prisma.withTenant(auth.tenantId, async (tx) => {
      // The new row refers to both. Whoever deactivates the person or suspends the organization holds that row and then
      // waits for the lock (dropFilesOf): in the other order the two would wait for each other.
      await tx.$queryRaw`SELECT 1 FROM tenants WHERE id = ${auth.tenantId}::uuid FOR KEY SHARE`;
      await tx.$queryRaw`SELECT 1 FROM users WHERE id = ${auth.userId}::uuid FOR KEY SHARE`;
      await lockExports(tx, auth.tenantId);
      const waiting = await tx.exportJob.count({
        where: { createdBy: auth.userId, status: 'QUEUED', source: { not: Prisma.DbNull } },
      });
      if (waiting >= WAITING_PER_PERSON)
        throw new AppError('RATE_LIMITED', 'Too many of your exports are waiting. Please wait until one is finished', {
          reason: 'TOO_MANY_WAITING',
          max: WAITING_PER_PERSON,
          retryAfterSeconds: 60,
        });
      await this.assertQuota(tx, auth.tenantId, rows);
      const created = await tx.exportJob.create({
        data: {
          tenantId: auth.tenantId,
          kind: input.kind,
          source: input.source,
          definition: stored as unknown as Prisma.InputJsonObject,
          filters: p.prepared.filters ?? {},
          format: input.format,
          locale: input.locale,
          status: 'QUEUED',
          totalRows: rows,
          totalEstimated: estimated,
          fileName: exportFileName(stored.title, todayIn(stored.timeZone), writer.extension),
          createdBy: auth.userId,
        },
      });
      await this.events.requested(tx, created, source.access.scopeType(p.grant), input.repeatOf);
      return created;
    });
    this.runner.kick();
    return this.view(job);
  }

  /** How the file shows days and times, and whose it is. */
  private async formats(tx: Tx, { tenantId, userId }: AuthContext) {
    const t = await tx.tenant.findUniqueOrThrow({ where: { id: tenantId }, select: { timezone: true, name: true } });
    const s = await tx.orgSettings.findUnique({ where: { tenantId }, select: { dateFormat: true, timeFormat: true } });
    const u = await tx.user.findUniqueOrThrow({ where: { id: userId }, select: { name: true } });
    return {
      timeZone: t.timezone,
      dateFormat: s?.dateFormat ?? ORG_SETTINGS_DEFAULTS.dateFormat,
      timeFormat: s?.timeFormat ?? ORG_SETTINGS_DEFAULTS.timeFormat,
      organization: t.name,
      person: u.name,
    };
  }

  /** Exact number of rows, or the planner's estimate when counting takes too long. */
  private async count(tenantId: string, query: Prisma.Sql): Promise<{ rows: number; estimated: boolean }> {
    try {
      const rows = await this.prisma.withTenant(tenantId, async (tx) => {
        await tx.$executeRaw`SELECT set_config('statement_timeout', ${String(COUNT_TIMEOUT_MS)}, true)`;
        const [r] = await tx.$queryRaw<{ n: bigint }[]>`SELECT count(*)::bigint AS n FROM (${query}) q`;
        return Number(r?.n ?? 0);
      });
      return { rows, estimated: false };
    } catch (e) {
      if (!isStatementTimeout(e)) throw e;
    }
    const rows = await this.prisma.withTenant(tenantId, async (tx) => {
      const [r] = await tx.$queryRaw<{ 'QUERY PLAN': { Plan: { 'Plan Rows': number } }[] }[]>`
        EXPLAIN (FORMAT JSON) ${query}`;
      return Math.ceil(r?.['QUERY PLAN'][0]?.Plan['Plan Rows'] ?? 0);
    });
    return { rows, estimated: true };
  }

  private async assertQuota(tx: Tx, tenantId: string, rows: number): Promise<void> {
    const q = await exportQuota(tx, this.entitlements, tenantId);
    if (q.limit !== null && q.used + rows > q.limit)
      throw new AppError('QUOTA_EXCEEDED', 'The export rows of this month are used up', {
        limitKey: LIMIT_KEYS.exportRowsPerMonth,
        used: q.used,
        limit: q.limit,
        requested: rows,
        upgradeHint: true,
      });
  }

  /** My jobs, newest first. */
  async list(auth: AuthContext, page = 1, pageSize = 50) {
    const where: Prisma.ExportJobWhereInput = { createdBy: auth.userId, source: { not: Prisma.DbNull } };
    return this.prisma.withTenant(auth.tenantId, async (tx) => ({
      items: (
        await tx.exportJob.findMany({
          where,
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          skip: (page - 1) * pageSize,
          take: pageSize,
        })
      ).map((j) => this.view(j)),
      total: await tx.exportJob.count({ where }),
    }));
  }

  /** A new job from what was asked then, with today's access, scope and quota; the old one stays as it is. */
  async repeat(auth: AuthContext, id: string) {
    const j = await this.prisma.withTenant(auth.tenantId, (tx) => this.mine(tx, auth, id));
    return this.request(auth, {
      kind: j.kind,
      source: j.source as Prisma.InputJsonObject,
      format: j.format as ExportFormat,
      locale: j.locale ?? 'en',
      repeatOf: j.id,
    });
  }

  private view(j: ExportJob) {
    return exportView(j, this.sources.get(j.kind) !== undefined);
  }

  private async mine(tx: Tx, auth: AuthContext, id: string): Promise<ExportJob> {
    const j = await tx.exportJob.findFirst({
      where: { id, createdBy: auth.userId, source: { not: Prisma.DbNull } },
    });
    if (!j) throw new AppError('NOT_FOUND', 'Export not found');
    return j;
  }

  get(auth: AuthContext, id: string) {
    return this.prisma.withTenant(auth.tenantId, async (tx) => this.view(await this.mine(tx, auth, id)));
  }

  /** QUEUED or RUNNING → CANCELLED (the runner stops at its next batch); cancelled twice is the same as once. */
  async cancel(auth: AuthContext, id: string) {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const now = new Date();
      const n = await tx.exportJob.updateMany({
        where: { id: (await this.mine(tx, auth, id)).id, status: { in: ['QUEUED', 'RUNNING'] } },
        data: { status: 'CANCELLED', reason: 'BY_USER', cancelledAt: now, finishedAt: now, leaseUntil: null },
      });
      const j = await this.mine(tx, auth, id);
      if (n.count) {
        await dropObjects(tx, j.id);
        await tx.exportJobSubject.deleteMany({ where: { jobId: j.id } });
        await this.sources.closed(tx, j);
      } else if (j.status !== 'CANCELLED')
        throw new AppError('CONFLICT', 'This export is already finished', { reason: 'FINISHED', status: j.status });
      return this.view(j);
    });
  }

  /**
   * Link to the file, valid for 5 minutes. The access rule is asked again; a file the person may no longer have is
   * deleted (403 EXPORT_SCOPE_CHANGED). The files module gives no link to these files, so there is no other way.
   */
  async download(auth: AuthContext, id: string): Promise<{ url: string; expiresAt: string; fileName: string }> {
    const r = await this.prisma.withTenant(
      auth.tenantId,
      async (tx): Promise<(SignedUrl & { name: string }) | AppError> => {
        const j = await this.mine(tx, auth, id);
        if (j.status === 'EXPIRED' || (j.status === 'READY' && j.expiresAt && j.expiresAt <= new Date()))
          throw new AppError('EXPORT_EXPIRED', 'This file is no longer available. Please create it again', {
            reason: j.reason ?? 'EXPIRED',
          });
        const file = j.fileId ? await tx.fileMetadata.findUnique({ where: { id: j.fileId } }) : null;
        if (j.status !== 'READY' || file?.status !== 'READY')
          throw new AppError('EXPORT_NOT_READY', 'The file is not ready', { status: j.status });
        const source = this.source(j.kind);
        const c = await this.access.check(tx, auth.userId, auth.tenantId, source, storedOf(j).definition);
        const subjects = await tx.exportJobSubject.findUnique({ where: { jobId: j.id } });
        // no record of whose data is inside: nobody can say that the person may still have it
        const made = fileRefOf(j, subjects);
        const allowed =
          c.allowed &&
          made !== null &&
          (await this.access.as(c.viewer, async () => {
            if (made.hashed) {
              const now = await source.access.scopeHash(tx, c.viewer, made.definition, c.grant);
              if (now !== subjects!.scopeHash) return false;
            }
            return source.access.mayDownload(tx, c.viewer, made, c.grant);
          }));
        if (!allowed) {
          await dropFile(tx, j, 'SCOPE_CHANGED');
          await this.events.denied(tx, auth, 'DOWNLOAD', c.allowed ? 'EXPORT_SCOPE_CHANGED' : c.code, j);
          // answered after the commit: the file stays deleted
          return new AppError('EXPORT_SCOPE_CHANGED', 'Your access has changed. Please create the file again');
        }
        const url = await this.storage.presignGet(
          { tenantId: auth.tenantId, key: file.storageKey, mime: file.mime!, fileName: file.fileName },
          DOWNLOAD_TTL_S,
        );
        await this.events.downloaded(tx, j);
        return { ...url, name: file.fileName! };
      },
    );
    if (r instanceof AppError) throw r;
    return { url: r.url, expiresAt: r.expiresAt.toISOString(), fileName: r.name };
  }
}

export type ExportJobView = ReturnType<typeof exportView>;
export function exportView(j: ExportJob, canRepeat: boolean) {
  const s = storedOf(j);
  const open = j.status === 'QUEUED' || j.status === 'RUNNING';
  return {
    id: j.id,
    kind: j.kind,
    source: j.source,
    filters: (j.filters ?? {}) as Record<string, unknown>,
    /** The filters for people: label and value in the language of the job */
    info: s.info,
    title: s.title,
    format: j.format as ExportFormat,
    locale: j.locale ?? 'en',
    status: j.status,
    /** FAILED, CANCELLED, EXPIRED: why */
    reason: j.reason,
    /** Paused or repeating a step because the database is slow; it goes on by itself */
    waiting: !open
      ? null
      : j.busyUntil && j.busyUntil > new Date()
        ? ('DATABASE_BUSY' as const)
        : j.status === 'QUEUED' && j.notBefore && j.notBefore > new Date()
          ? ('REPORT_BUILDING' as const)
          : null,
    rows: j.status === 'READY' || j.status === 'EXPIRED' ? j.rowCount : j.progressRows,
    totalRows: j.totalRows,
    totalEstimated: j.totalEstimated,
    orderApplied: s.orderApplied,
    sizeBytes: j.sizeBytes === null ? null : Number(j.sizeBytes),
    fileName: j.fileName,
    canRepeat,
    createdAt: j.createdAt.toISOString(),
    startedAt: j.startedAt?.toISOString() ?? null,
    finishedAt: j.finishedAt?.toISOString() ?? null,
    expiresAt: j.expiresAt?.toISOString() ?? null,
  };
}
