import { createHash } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import { AuditService } from '../common/audit/audit.service.js';
import type { AuthContext } from '../common/decorators/auth-context.js';
import { AppError } from '../common/errors/app-error.js';
import { toCsv } from '../common/export/csv.js';
import type { ImportKind } from '../contracts/org-setup.js';
import type { ImportJob as ImportJobRow } from '../generated/prisma/client.js';
import { PrismaService, type Tx } from '../prisma/prisma.service.js';
import { ScopeService } from '../rbac/scope.service.js';
import { IMPORT_HANDLERS, type ImportHandler } from './import-handler.js';
import { ImportRunner } from './import-runner.js';
import { writeXlsx } from './xlsx.js';
import { ParseWorkerError, runParse, transferableCopy } from '../common/parse-worker/run-parse.js';
import type { ParsedUpload } from './parse-upload.js';

const ROW_INSERT_CHUNK = 2000;

/** Template column key of a header cell: the key itself, or any of its labels (case / space insensitive). */
const norm = (s: string) => s.toLowerCase().replace(/[\s_*-]+/g, '');

/**
 * Shared import framework (PHASE7_CONTRACT §2 / §11.1): upload → rows stored → background validation (preview) →
 * import of valid rows (partial by default) → error report. Every job is audited with the file hash.
 */
@Injectable()
export class ImportsService {
  private readonly handlers: Map<ImportKind, ImportHandler>;

  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly scope: ScopeService,
    private readonly runner: ImportRunner,
    @Inject(IMPORT_HANDLERS) handlers: ImportHandler[],
  ) {
    this.handlers = new Map(handlers.map((h) => [h.kind, h]));
  }

  handler(kind: ImportKind): ImportHandler {
    const h = this.handlers.get(kind);
    if (!h) throw new AppError('NOT_FOUND', 'Unknown import kind');
    return h;
  }

  /** Templates the caller may use (the kind's permission held). */
  templates(held: (key: string) => boolean) {
    return [...this.handlers.values()].filter((h) => held(h.permission)).map((h) => this.template(h));
  }

  template(h: ImportHandler) {
    return {
      kind: h.kind,
      version: h.version,
      columns: h.columns.map((c) => ({ ...c })),
      keyColumn: h.keyColumn,
      maxRows: h.maxRows,
      permission: h.permission,
    };
  }

  /** Template file: header row (column keys) + one example row. */
  templateFile(h: ImportHandler, format: 'csv' | 'xlsx'): { body: Buffer | string; fileName: string; type: string } {
    const header = h.columns.map((c) => c.key);
    const example = h.columns.map((c) => c.example);
    const base = `${h.kind.toLowerCase()}-import-v${h.version}`;
    if (format === 'xlsx')
      return {
        body: Buffer.from(writeXlsx(header, [example], h.kind)),
        fileName: `${base}.xlsx`,
        type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      };
    return { body: toCsv(header, [example]), fileName: `${base}.csv`, type: 'text/csv; charset=utf-8' };
  }

  /** Maps the header to template keys; unknown / missing required columns → 400 IMPORT_TEMPLATE_MISMATCH. */
  private mapHeader(h: ImportHandler, header: string[]): (string | null)[] {
    const byNorm = new Map<string, string>();
    for (const c of h.columns) {
      byNorm.set(norm(c.key), c.key);
      for (const l of Object.values(c.labels)) if (l) byNorm.set(norm(l), c.key);
    }
    const keys = header.map((x) => (x ? (byNorm.get(norm(x)) ?? null) : null));
    const unknown = header.filter((x, i) => x && keys[i] === null);
    const dup = keys.filter((k, i) => k && keys.indexOf(k) !== i);
    const missing = h.columns.filter((c) => c.required && !keys.includes(c.key)).map((c) => c.key);
    if (unknown.length || missing.length || dup.length)
      throw new AppError('VALIDATION_FAILED', 'The file does not match the import template', [
        {
          path: 'file',
          code: 'IMPORT_TEMPLATE_MISMATCH',
          params: {
            templateVersion: h.version,
            unknownColumns: unknown,
            missingColumns: missing,
            duplicateColumns: dup,
          },
        },
      ]);
    return keys;
  }

  async upload(
    auth: AuthContext,
    kind: ImportKind,
    body: unknown,
    q: { mode: 'PREVIEW' | 'COMMIT'; partial: boolean; fileName: string },
  ) {
    const h = this.handler(kind);
    if (!Buffer.isBuffer(body) || body.length === 0)
      throw new AppError('VALIDATION_FAILED', 'Send the file as the request body (text/csv or .xlsx)', [
        { path: 'file', code: 'FILE_EMPTY' },
      ]);
    // Parsed in a worker thread with a deadline (security H2): a hostile file never blocks the event loop
    let parsed: ParsedUpload;
    try {
      parsed = await runParse({ op: 'upload', buf: transferableCopy(body), fileName: q.fileName, maxRows: h.maxRows });
    } catch (e) {
      if (e instanceof ParseWorkerError)
        throw new AppError('VALIDATION_FAILED', e.message, [
          { path: 'file', code: e.code === 'CSV_EMPTY' ? 'FILE_EMPTY' : e.code },
        ]);
      throw e;
    }
    const keys = this.mapHeader(h, parsed.header);
    const rows = parsed.rows
      .map((cells, i) => {
        const data: Record<string, string> = {};
        keys.forEach((k, c) => {
          if (k) data[k] = (cells[c] ?? '').trim();
        });
        return { rowNo: i + 2, data };
      })
      .filter((r) => Object.values(r.data).some((v) => v !== ''));
    if (!rows.length)
      throw new AppError('VALIDATION_FAILED', 'The file has no data rows', [{ path: 'file', code: 'FILE_EMPTY' }]);
    if (rows.length > h.maxRows)
      throw new AppError('VALIDATION_FAILED', `At most ${h.maxRows} rows per file`, [
        { path: 'file', code: 'TOO_MANY_ROWS', params: { max: h.maxRows } },
      ]);
    const fileHash = createHash('sha256').update(body).digest('hex');
    const grant = this.scope.grantOf(h.permission);
    const job = await this.prisma.withTenant(
      auth.tenantId,
      async (tx) => {
        const j = await tx.importJob.create({
          data: {
            tenantId: auth.tenantId,
            kind,
            templateVersion: h.version,
            fileName: q.fileName,
            fileHash,
            format: parsed.format,
            mode: q.mode,
            status: 'QUEUED',
            partial: q.partial,
            totalRows: rows.length,
            options: {
              scope: grant.scope,
              maxDepth: grant.maxDepth,
              actor: { sessionId: auth.sessionId, tenantCode: auth.tenantCode },
            },
            createdBy: auth.userId,
          },
        });
        for (let i = 0; i < rows.length; i += ROW_INSERT_CHUNK) {
          await tx.importRow.createMany({
            data: rows.slice(i, i + ROW_INSERT_CHUNK).map((r) => ({
              tenantId: auth.tenantId,
              jobId: j.id,
              rowNo: r.rowNo,
              data: r.data,
            })),
          });
        }
        await this.audit.record(tx, {
          tenantId: auth.tenantId,
          actorUserId: auth.userId,
          action: 'import.uploaded',
          entity: 'import_job',
          entityId: j.id,
          after: {
            kind,
            fileName: q.fileName,
            fileHash,
            format: parsed.format,
            rows: rows.length,
            mode: q.mode,
            partial: q.partial,
          },
        });
        return j;
      },
      { timeoutMs: 120_000 },
    );
    this.runner.kick(auth.tenantId, job.id);
    return this.prisma.withTenant(auth.tenantId, (tx) => this.view(tx, job));
  }

  /**
   * Kinds whose jobs of OTHER people the caller may open (security M1): the kind's permission held with ORG scope —
   * the raw rows may name anyone in the organization (customers, employees' mobiles and e-mails). Everyone else sees
   * only the jobs they uploaded or committed.
   */
  private orgWideKinds(held: (k: string) => boolean): string[] {
    return [...this.handlers.values()]
      .filter((h) => held(h.permission) && this.scope.grantOf(h.permission).scope === 'ORG')
      .map((h) => h.kind as string);
  }

  private async visibleJob(tx: Tx, auth: AuthContext, id: string, held: (k: string) => boolean) {
    const j = await tx.importJob.findFirst({ where: { id } });
    if (!j || !held(this.handler(j.kind as ImportKind).permission)) throw new AppError('NOT_FOUND', 'Import not found');
    const mine = j.createdBy === auth.userId || j.committedBy === auth.userId;
    if (!mine && !this.orgWideKinds(held).includes(j.kind)) throw new AppError('NOT_FOUND', 'Import not found');
    return j;
  }

  async view(tx: Tx, j: ImportJobRow, names?: Map<string, string>) {
    const [user, committer, processed] = await Promise.all([
      names
        ? Promise.resolve({ id: j.createdBy, name: names.get(j.createdBy) ?? '' })
        : tx.user.findFirst({ where: { id: j.createdBy }, select: { id: true, name: true } }),
      !j.committedBy
        ? Promise.resolve(null)
        : names
          ? Promise.resolve({ id: j.committedBy, name: names.get(j.committedBy) ?? '' })
          : tx.user.findFirst({ where: { id: j.committedBy }, select: { id: true, name: true } }),
      j.status === 'VALIDATING'
        ? tx.importRow.count({ where: { jobId: j.id, status: { not: 'PENDING' } } })
        : j.status === 'IMPORTING'
          ? tx.importRow.count({
              where: { jobId: j.id, status: { in: ['CREATED', 'UPDATED', 'UNCHANGED', 'FAILED', 'INVALID'] } },
            })
          : Promise.resolve(['QUEUED', 'CANCELLED'].includes(j.status) ? 0 : j.totalRows),
    ]);
    return {
      id: j.id,
      kind: j.kind as ImportKind,
      templateVersion: j.templateVersion,
      fileName: j.fileName,
      fileHash: j.fileHash,
      format: j.format as 'CSV' | 'XLSX',
      mode: j.mode as 'PREVIEW' | 'COMMIT',
      status: j.status as 'QUEUED',
      partial: j.partial,
      totalRows: j.totalRows,
      validRows: j.validRows,
      invalidRows: j.invalidRows,
      createdCount: j.createdCount,
      updatedCount: j.updatedCount,
      unchangedCount: j.unchangedCount,
      failedCount: j.failedCount,
      processedRows: processed,
      error: j.error,
      createdBy: { id: j.createdBy, name: user?.name ?? '' },
      committedBy: committer ? { id: committer.id, name: committer.name } : null,
      createdAt: j.createdAt.toISOString(),
      startedAt: j.startedAt?.toISOString() ?? null,
      validatedAt: j.validatedAt?.toISOString() ?? null,
      finishedAt: j.finishedAt?.toISOString() ?? null,
    };
  }

  async list(
    auth: AuthContext,
    held: (k: string) => boolean,
    q: { kind?: ImportKind; page: number; pageSize: number },
  ) {
    const kinds = [...this.handlers.values()].filter((h) => held(h.permission)).map((h) => h.kind as string);
    const orgWide = this.orgWideKinds(held);
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const where = {
        kind: { in: q.kind ? kinds.filter((k) => k === q.kind) : kinds },
        // security M1: other people's jobs only for kinds held with ORG scope
        OR: [{ createdBy: auth.userId }, { committedBy: auth.userId }, { kind: { in: orgWide } }],
      };
      const [rows, total] = await Promise.all([
        tx.importJob.findMany({
          where,
          orderBy: { createdAt: 'desc' },
          skip: (q.page - 1) * q.pageSize,
          take: q.pageSize,
        }),
        tx.importJob.count({ where }),
      ]);
      // review L5: one names query for the page (counts of running jobs stay per job)
      const uids = [...new Set(rows.flatMap((r) => [r.createdBy, r.committedBy]).filter((x): x is string => !!x))];
      const names = new Map(
        (await tx.user.findMany({ where: { id: { in: uids } }, select: { id: true, name: true } })).map((u) => [
          u.id,
          u.name,
        ]),
      );
      const items = [];
      for (const r of rows) items.push(await this.view(tx, r, names));
      return { items, total };
    });
  }

  async get(auth: AuthContext, held: (k: string) => boolean, id: string) {
    return this.prisma.withTenant(auth.tenantId, async (tx) =>
      this.view(tx, await this.visibleJob(tx, auth, id, held)),
    );
  }

  async rows(
    auth: AuthContext,
    held: (k: string) => boolean,
    id: string,
    q: { status?: string; cursor?: number; limit: number },
  ) {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      await this.visibleJob(tx, auth, id, held);
      // security L7: raw rows hold personal data — every page read is audited
      await this.audit.record(tx, {
        tenantId: auth.tenantId,
        actorUserId: auth.userId,
        action: 'import.rows_viewed',
        entity: 'import_job',
        entityId: id,
        metadata: { status: q.status ?? null, cursor: q.cursor ?? null, limit: q.limit },
      });
      const rows = await tx.importRow.findMany({
        where: {
          jobId: id,
          ...(q.status ? { status: q.status } : {}),
          ...(q.cursor !== undefined ? { rowNo: { gt: q.cursor } } : {}),
        },
        orderBy: { rowNo: 'asc' },
        take: q.limit + 1,
      });
      const page = rows.slice(0, q.limit);
      return {
        items: page.map((r) => ({
          rowNo: r.rowNo,
          status: r.status as 'PENDING',
          data: publicData(r.data),
          errors: r.errors as { column: string | null; code: string; message: string }[],
          rowKey: r.rowKey,
          entityId: r.entityId,
        })),
        nextCursor: rows.length > q.limit ? String(page[page.length - 1]!.rowNo) : null,
      };
    });
  }

  /** Error report (I.3): one line per error — row, key, column, code, message — then the row's original cells. */
  async errorReport(auth: AuthContext, held: (k: string) => boolean, id: string) {
    return this.prisma.withTenant(
      auth.tenantId,
      async (tx) => {
        const j = await this.visibleJob(tx, auth, id, held);
        const h = this.handler(j.kind as ImportKind);
        const cols = h.columns.map((c) => c.key);
        // review L5: cursor pages, never every failed row at once
        const lines: (string | number)[][] = [];
        for (let after = 0; ;) {
          const rows = await tx.importRow.findMany({
            where: { jobId: id, status: { in: ['INVALID', 'FAILED'] }, rowNo: { gt: after } },
            orderBy: { rowNo: 'asc' },
            take: 2000,
            select: { rowNo: true, rowKey: true, status: true, data: true, errors: true },
          });
          for (const r of rows) {
            const data = r.data as Record<string, string>;
            const errs = r.errors as { column: string | null; code: string; message: string }[];
            for (const e of errs.length ? errs : [{ column: null, code: r.status, message: '' }])
              lines.push([
                r.rowNo,
                r.rowKey ?? '',
                e.column ?? '',
                e.code,
                e.message,
                ...cols.map((c) => data[c] ?? ''),
              ]);
          }
          if (rows.length < 2000) break;
          after = rows[rows.length - 1]!.rowNo;
        }
        await this.audit.record(tx, {
          tenantId: auth.tenantId,
          actorUserId: auth.userId,
          action: 'import.error_report_downloaded',
          entity: 'import_job',
          entityId: id,
          metadata: { lines: lines.length },
        });
        return {
          fileName: `${j.kind.toLowerCase()}-import-errors-${j.id.slice(0, 8)}.csv`,
          body: toCsv(['row', 'key', 'column', 'code', 'message', ...cols], lines),
        };
      },
      { timeoutMs: 60_000 },
    );
  }

  /** PREVIEW_READY → import the valid rows (re-validated: data may have changed since the preview). */
  async commit(auth: AuthContext, held: (k: string) => boolean, id: string, partial?: boolean) {
    const job = await this.prisma.withTenant(auth.tenantId, async (tx) => {
      const j = await this.visibleJob(tx, auth, id, held);
      const o = (j.options ?? {}) as Record<string, unknown>;
      const grant = this.scope.grantOf(this.handler(j.kind as ImportKind).permission);
      const upd = await tx.importJob.updateMany({
        where: { id, status: 'PREVIEW_READY' },
        data: {
          mode: 'COMMIT',
          status: 'QUEUED',
          ...(partial !== undefined ? { partial } : {}),
          // security L7: the uploader stays created_by; the committer acts for the import pass (its own session)
          committedBy: auth.userId,
          options: {
            ...o,
            scope: grant.scope,
            maxDepth: grant.maxDepth,
            actor: { sessionId: auth.sessionId, tenantCode: auth.tenantCode },
          },
          attempt: 0,
          updatedAt: new Date(),
        },
      });
      if (!upd.count)
        throw new AppError('INVALID_TRANSITION', 'Only a validated preview can be imported', {
          status: j.status,
          allowed: ['PREVIEW_READY'],
        });
      await this.audit.record(tx, {
        tenantId: auth.tenantId,
        actorUserId: auth.userId,
        action: 'import.committed',
        entity: 'import_job',
        entityId: id,
        after: { partial: partial ?? j.partial, fileHash: j.fileHash },
      });
      return tx.importJob.findUniqueOrThrow({ where: { id } });
    });
    this.runner.kick(auth.tenantId, id);
    return this.prisma.withTenant(auth.tenantId, (tx) => this.view(tx, job));
  }

  async cancel(auth: AuthContext, held: (k: string) => boolean, id: string) {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const j = await this.visibleJob(tx, auth, id, held);
      const upd = await tx.importJob.updateMany({
        where: { id, status: { in: ['QUEUED', 'PREVIEW_READY'] } },
        data: { status: 'CANCELLED', finishedAt: new Date(), updatedAt: new Date() },
      });
      if (!upd.count)
        throw new AppError('INVALID_TRANSITION', 'A running or finished import cannot be cancelled', {
          status: j.status,
          allowed: ['QUEUED', 'PREVIEW_READY'],
        });
      await this.audit.record(tx, {
        tenantId: auth.tenantId,
        actorUserId: auth.userId,
        action: 'import.cancelled',
        entity: 'import_job',
        entityId: id,
      });
      return this.view(tx, await tx.importJob.findUniqueOrThrow({ where: { id } }));
    });
  }
}

/** Row cells as shown to people: enrichment keys (`_…`, e.g. geocoding results) are internal. */
function publicData(d: unknown): Record<string, string> {
  return Object.fromEntries(Object.entries((d ?? {}) as Record<string, string>).filter(([k]) => !k.startsWith('_')));
}
