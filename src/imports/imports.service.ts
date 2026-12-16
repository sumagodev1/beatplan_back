import { createHash } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import { AuditService } from '../common/audit/audit.service.js';
import type { AuthContext } from '../common/decorators/auth-context.js';
import { AppError } from '../common/errors/app-error.js';
import { CsvError, parseCsv } from '../common/export/csv-parse.js';
import { toCsv } from '../common/export/csv.js';
import type { ImportKind } from '../contracts/org-setup.js';
import type { ImportJob as ImportJobRow } from '../generated/prisma/client.js';
import { PrismaService, type Tx } from '../prisma/prisma.service.js';
import { ScopeService } from '../rbac/scope.service.js';
import { IMPORT_HANDLERS, type ImportHandler } from './import-handler.js';
import { ImportRunner } from './import-runner.js';
import { readXlsx, writeXlsx, XlsxError } from './xlsx.js';

const ROW_INSERT_CHUNK = 2000;

export type ParsedUpload = { format: 'CSV' | 'XLSX'; header: string[]; rows: string[][] };

/** Detects the format (zip signature = XLSX) and returns the header + data rows as strings. */
export function parseUpload(buf: Buffer, fileName: string, maxRows: number): ParsedUpload {
  const isZip = buf.length >= 4 && buf[0] === 0x50 && buf[1] === 0x4b && buf[2] === 0x03 && buf[3] === 0x04;
  const bad = (code: string, message: string) => new AppError('VALIDATION_FAILED', message, [{ path: 'file', code }]);
  try {
    if (isZip || /\.xlsx$/i.test(fileName)) {
      if (!isZip) throw bad('XLSX_INVALID', 'The file is not a valid .xlsx workbook');
      const all = readXlsx(buf, { maxRows });
      if (!all.length) throw bad('FILE_EMPTY', 'The file is empty');
      return { format: 'XLSX', header: all[0]!.map((h) => h.trim()), rows: all.slice(1) };
    }
    const text = new TextDecoder('utf-8', { fatal: false }).decode(buf);
    const t = parseCsv(text, { maxRows });
    return { format: 'CSV', header: t.header.map((h) => h.trim()), rows: t.rows };
  } catch (e) {
    if (e instanceof CsvError) throw bad(e.code === 'CSV_EMPTY' ? 'FILE_EMPTY' : e.code, e.message);
    if (e instanceof XlsxError) throw bad(e.code, e.message);
    throw e;
  }
}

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
    const parsed = parseUpload(body, q.fileName, h.maxRows);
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

  private async visibleJob(tx: Tx, auth: AuthContext, id: string, held: (k: string) => boolean) {
    const j = await tx.importJob.findFirst({ where: { id } });
    // Another person's job is visible to holders of the kind's permission (audit / support) — the rows carry the
    // same data the permission imports anyway.
    if (!j || !held(this.handler(j.kind as ImportKind).permission)) throw new AppError('NOT_FOUND', 'Import not found');
    return j;
  }

  async view(tx: Tx, j: ImportJobRow) {
    const [user, processed] = await Promise.all([
      tx.user.findFirst({ where: { id: j.createdBy }, select: { id: true, name: true } }),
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
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const where = { kind: { in: q.kind ? kinds.filter((k) => k === q.kind) : kinds } };
      const [rows, total] = await Promise.all([
        tx.importJob.findMany({
          where,
          orderBy: { createdAt: 'desc' },
          skip: (q.page - 1) * q.pageSize,
          take: q.pageSize,
        }),
        tx.importJob.count({ where }),
      ]);
      const items = [];
      for (const r of rows) items.push(await this.view(tx, r));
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
          data: r.data as Record<string, string>,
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
        const rows = await tx.importRow.findMany({
          where: { jobId: id, status: { in: ['INVALID', 'FAILED'] } },
          orderBy: { rowNo: 'asc' },
        });
        const lines: (string | number)[][] = [];
        for (const r of rows) {
          const data = r.data as Record<string, string>;
          const errs = r.errors as { column: string | null; code: string; message: string }[];
          for (const e of errs.length ? errs : [{ column: null, code: r.status, message: '' }])
            lines.push([r.rowNo, r.rowKey ?? '', e.column ?? '', e.code, e.message, ...cols.map((c) => data[c] ?? '')]);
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
      if (j.createdBy !== auth.userId && !held(this.handler(j.kind as ImportKind).permission))
        throw new AppError('NOT_FOUND', 'Import not found');
      const upd = await tx.importJob.updateMany({
        where: { id, status: 'PREVIEW_READY' },
        data: {
          mode: 'COMMIT',
          status: 'QUEUED',
          ...(partial !== undefined ? { partial } : {}),
          createdBy: auth.userId,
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
