import { Inject, Injectable, type OnApplicationBootstrap, type OnModuleDestroy } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import { AuditService } from '../common/audit/audit.service.js';
import { RequestContext } from '../common/context/request-context.js';
import { AuthzService } from '../rbac/authz.service.js';
import { grantFor, OWN_GRANT, type ScopeGrant } from '../rbac/scope.js';
import { todayIn } from '../common/dates.js';
import { logger } from '../common/logging/logger.js';
import { APP_CONFIG } from '../config/config.module.js';
import type { AppConfig } from '../config/config.schema.js';
import type { ImportJob } from '../generated/prisma/client.js';
import { type DataScope, Prisma } from '../generated/prisma/client.js';
import { PrismaService, type Tx } from '../prisma/prisma.service.js';
import { IMPORT_HANDLERS, type ImportCtx, type ImportHandler, type RawRow } from './import-handler.js';

/** Rows per chunk transaction (validation and apply). */
export const IMPORT_CHUNK = 500;
/** A VALIDATING / IMPORTING job whose lease was not renewed for this long is resumed by another tick. */
const LEASE_MS = 5 * 60_000;
const RECOVERY_MS = 60_000;
const MAX_ATTEMPTS = 3;

/**
 * In-process import runner (DECISIONS_LOG 2026-12-16 "import job runner"; BullMQ stays a GAPS row). Jobs run one at
 * a time per API instance, outside the request, in chunks of IMPORT_CHUNK rows — each chunk its own tenant
 * transaction — so a 50k-row file never holds one long transaction. A claimed job carries a lease renewed per chunk;
 * a crashed run (instance died) is resumed by the recovery tick: validation restarts, the import pass continues with
 * the rows not yet applied (row statuses are the checkpoint, the apply is idempotent by the natural key).
 */
@Injectable()
export class ImportRunner implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly queue: { tenantId: string; jobId: string }[] = [];
  private running: Promise<void> | null = null;
  private timer: NodeJS.Timeout | null = null;
  private handlers: Map<string, ImportHandler> | null = null;
  /** Scope of the running job's uploader for the kind's permission (one job at a time). */
  private grant: ScopeGrant = OWN_GRANT;

  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly authz: AuthzService,
    private readonly moduleRef: ModuleRef,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  private handler(kind: string): ImportHandler {
    if (!this.handlers) {
      const list = this.moduleRef.get<ImportHandler[]>(IMPORT_HANDLERS, { strict: false });
      this.handlers = new Map(list.map((h) => [h.kind, h]));
    }
    const h = this.handlers.get(kind);
    if (!h) throw new Error(`No import handler for ${kind}`);
    return h;
  }

  onApplicationBootstrap(): void {
    if (this.config.NODE_ENV === 'test' && !this.config.JOBS_ENABLED) return;
    this.timer = setInterval(() => void this.recover(), RECOVERY_MS);
    this.timer.unref();
    void this.recover();
  }

  async onModuleDestroy(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.queue.length = 0;
    await this.running?.catch(() => undefined);
  }

  /** Queues a job for this instance (after upload / commit). */
  kick(tenantId: string, jobId: string): void {
    if (!this.queue.some((q) => q.jobId === jobId)) this.queue.push({ tenantId, jobId });
    if (!this.running) this.running = this.drain();
  }

  /** Resolves when the queue is empty (tests, shutdown). */
  async idle(): Promise<void> {
    while (this.running) await this.running;
  }

  private async drain(): Promise<void> {
    await new Promise((r) => setImmediate(r));
    try {
      for (let next = this.queue.shift(); next; next = this.queue.shift()) {
        try {
          await this.run(next.tenantId, next.jobId);
        } catch (e) {
          logger.error({ err: e, jobId: next.jobId }, 'import job crashed');
          await this.fail(next.tenantId, next.jobId, 'INTERNAL_ERROR').catch(() => undefined);
        }
      }
    } finally {
      this.running = null;
    }
  }

  /** Jobs left QUEUED (instance restarted) or whose lease expired (instance died) — across organizations. */
  async recover(): Promise<void> {
    try {
      const rows = await this.prisma.withPlatform((tx) =>
        tx.importJob.findMany({
          where: {
            OR: [{ status: 'QUEUED' }, { status: { in: ['VALIDATING', 'IMPORTING'] }, leaseUntil: { lt: new Date() } }],
          },
          select: { id: true, tenantId: true },
          orderBy: { createdAt: 'asc' },
          take: 20,
        }),
      );
      for (const r of rows) this.kick(r.tenantId, r.id);
    } catch (e) {
      logger.warn({ err: e }, 'import recovery scan failed');
    }
  }

  /** Claims QUEUED or an expired lease → VALIDATING / IMPORTING. Null when another instance owns it. */
  private async claim(tenantId: string, jobId: string): Promise<ImportJob | null> {
    return this.prisma.withTenant(tenantId, async (tx) => {
      const now = new Date();
      const j = await tx.importJob.findFirst({ where: { id: jobId } });
      if (!j) return null;
      const resumable =
        j.status === 'QUEUED' ||
        ((j.status === 'VALIDATING' || j.status === 'IMPORTING') && (!j.leaseUntil || j.leaseUntil < now));
      if (!resumable) return null;
      if (j.attempt >= MAX_ATTEMPTS && j.status !== 'QUEUED') {
        await tx.importJob.update({
          where: { id: jobId },
          data: { status: 'FAILED', error: 'MAX_ATTEMPTS', finishedAt: now, updatedAt: now },
        });
        return null;
      }
      const upd = await tx.importJob.updateMany({
        where: { id: jobId, status: j.status, updatedAt: j.updatedAt },
        data: {
          status: j.status === 'IMPORTING' ? 'IMPORTING' : 'VALIDATING',
          leaseUntil: new Date(now.getTime() + LEASE_MS),
          attempt: { increment: 1 },
          startedAt: j.startedAt ?? now,
          updatedAt: now,
        },
      });
      return upd.count ? tx.importJob.findUniqueOrThrow({ where: { id: jobId } }) : null;
    });
  }

  private ctxFor(tx: Tx, j: ImportJob, today: string): ImportCtx {
    const o = (j.options ?? {}) as {
      scope?: DataScope;
      maxDepth?: number | null;
      actor?: { sessionId?: string; tenantCode?: string };
    };
    return {
      tx,
      tenantId: j.tenantId,
      actor: {
        tenantId: j.tenantId,
        userId: j.createdBy,
        sessionId: o.actor?.sessionId ?? '',
        tenantCode: o.actor?.tenantCode ?? '',
      },
      visible: { scope: this.grant.scope, actorId: j.createdBy, maxDepth: this.grant.maxDepth },
      today,
      jobId: j.id,
      options: j.options as Record<string, unknown>,
    };
  }

  private async rowsOf(tx: Tx, jobId: string, after: number, statuses: string[] | null): Promise<RawRow[]> {
    const rows = await tx.importRow.findMany({
      where: { jobId, rowNo: { gt: after }, ...(statuses ? { status: { in: statuses } } : {}) },
      orderBy: { rowNo: 'asc' },
      take: IMPORT_CHUNK,
      select: { rowNo: true, data: true },
    });
    return rows.map((r) => ({ rowNo: r.rowNo, data: r.data as Record<string, string> }));
  }

  async run(tenantId: string, jobId: string): Promise<void> {
    const j = await this.claim(tenantId, jobId);
    if (!j) return;
    const h = this.handler(j.kind);
    // The uploader's CURRENT authorization (never a snapshot): a person who lost the kind's permission since the
    // upload gets a FAILED job. Every chunk then runs with the uploader's per-permission scopes (CR-006) in a request
    // context, so the services reused by the handlers apply the same scope rules as the API.
    const tenant = await this.prisma.client.tenant.findUnique({ where: { id: tenantId } });
    if (!tenant) return;
    const authz = await this.prisma.withTenant(tenantId, (tx) => this.authz.resolve(tx, tenant, j.createdBy));
    if (!authz.permissions.has(h.permission)) {
      await this.fail(tenantId, jobId, 'FORBIDDEN');
      return;
    }
    const o = (j.options ?? {}) as { actor?: { sessionId?: string; tenantCode?: string } };
    await RequestContext.run(
      {
        requestId: `import:${jobId}`,
        tenantId,
        tenantCode: tenant.code,
        userId: j.createdBy,
        sessionId: o.actor?.sessionId,
        channel: 'WEB',
        dataScope: authz.dataScope,
        scopes: authz.scopes,
        roleKeys: authz.roles.map((r) => r.key),
      },
      () => this.process(tenantId, jobId, j, h, grantFor(authz.scopes, [h.permission])),
    );
  }

  private async process(tenantId: string, jobId: string, j: ImportJob, h: ImportHandler, grant: ScopeGrant) {
    this.grant = grant;
    const tz = await this.prisma.client.tenant.findUnique({ where: { id: tenantId }, select: { timezone: true } });
    const today = todayIn(tz?.timezone ?? 'Asia/Kolkata');
    const opts = { timeoutMs: 120_000 };

    // ── validation pass (preview, or an all-or-nothing commit) ──
    if (j.status === 'VALIDATING' && (j.mode === 'PREVIEW' || !j.partial)) {
      await this.prisma.withTenant(tenantId, (tx) =>
        tx.importRow.updateMany({ where: { jobId }, data: { status: 'PENDING', errors: [], rowKey: null } }),
      );
      let state = await this.prisma.withTenant(tenantId, (tx) => h.prepare(this.ctxFor(tx, j, today)), opts);
      let valid = 0;
      let invalid = 0;
      for (let after = 0; ;) {
        const done = await this.prisma.withTenant(
          tenantId,
          async (tx) => {
            if (!(await this.alive(tx, jobId))) return null;
            const rows = await this.rowsOf(tx, jobId, after, null);
            if (!rows.length) return 0;
            const res = await h.validate(this.ctxFor(tx, j, today), state, rows);
            await writeRows(
              tx,
              jobId,
              res.map((r) => ({
                rowNo: r.rowNo,
                status: r.errors.length ? 'INVALID' : 'VALID',
                errors: r.errors,
                rowKey: r.rowKey,
              })),
            );
            for (const r of res) {
              if (r.errors.length) invalid++;
              else valid++;
            }
            await this.renew(tx, jobId, { validRows: valid, invalidRows: invalid });
            after = rows[rows.length - 1]!.rowNo;
            return rows.length;
          },
          opts,
        );
        if (done === null) return; // cancelled / taken over
        if (!done) break;
      }
      state = undefined;
      const now = new Date();
      if (j.mode === 'PREVIEW') {
        await this.finish(tenantId, jobId, { status: 'PREVIEW_READY', validatedAt: now, leaseUntil: null });
        return;
      }
      if (invalid > 0) {
        await this.finish(tenantId, jobId, {
          status: 'FAILED',
          error: 'INVALID_ROWS',
          validatedAt: now,
          finishedAt: now,
          leaseUntil: null,
        });
        return;
      }
      await this.prisma.withTenant(tenantId, (tx) =>
        tx.importJob.update({ where: { id: jobId }, data: { status: 'IMPORTING', validatedAt: now, updatedAt: now } }),
      );
    } else if (j.status === 'VALIDATING') {
      await this.prisma.withTenant(tenantId, async (tx) => {
        await tx.importRow.updateMany({ where: { jobId }, data: { status: 'PENDING', errors: [], rowKey: null } });
        await tx.importJob.update({
          where: { id: jobId },
          data: { status: 'IMPORTING', validRows: 0, invalidRows: 0, updatedAt: new Date() },
        });
      });
    }

    // ── import pass: validate + apply per chunk (rows not yet applied) ──
    const state = await this.prisma.withTenant(tenantId, (tx) => h.prepare(this.ctxFor(tx, j, today)), opts);
    for (let after = 0; ;) {
      const done = await this.prisma.withTenant(
        tenantId,
        async (tx) => {
          if (!(await this.alive(tx, jobId))) return null;
          const rows = await this.rowsOf(tx, jobId, after, ['PENDING', 'VALID']);
          if (!rows.length) return 0;
          const ctx = this.ctxFor(tx, j, today);
          const checked = await h.validate(ctx, state, rows);
          const bad = new Map(checked.filter((c) => c.errors.length).map((c) => [c.rowNo, c]));
          const keys = new Map(checked.map((c) => [c.rowNo, c.rowKey]));
          const good = rows.filter((r) => !bad.has(r.rowNo));
          const applied = good.length ? await h.apply(ctx, state, good) : [];
          const counts = {
            validRows: 0,
            invalidRows: bad.size,
            createdCount: 0,
            updatedCount: 0,
            unchangedCount: 0,
            failedCount: 0,
          };
          for (const a of applied) {
            counts.validRows++;
            if (a.status === 'CREATED') counts.createdCount++;
            else if (a.status === 'UPDATED') counts.updatedCount++;
            else if (a.status === 'UNCHANGED') counts.unchangedCount++;
            else counts.failedCount++;
          }
          await writeRows(tx, jobId, [
            ...[...bad.values()].map((b) => ({
              rowNo: b.rowNo,
              status: 'INVALID',
              errors: b.errors,
              rowKey: b.rowKey,
            })),
            ...applied.map((a) => ({
              rowNo: a.rowNo,
              status: a.status,
              errors: a.errors ?? [],
              rowKey: keys.get(a.rowNo) ?? null,
              entityId: a.entityId ?? null,
            })),
          ]);
          await tx.importJob.update({
            where: { id: jobId },
            data: {
              validRows: { increment: counts.validRows },
              invalidRows: { increment: counts.invalidRows },
              createdCount: { increment: counts.createdCount },
              updatedCount: { increment: counts.updatedCount },
              unchangedCount: { increment: counts.unchangedCount },
              failedCount: { increment: counts.failedCount },
              leaseUntil: new Date(Date.now() + LEASE_MS),
              updatedAt: new Date(),
            },
          });
          after = rows[rows.length - 1]!.rowNo;
          return rows.length;
        },
        opts,
      );
      if (done === null) return;
      if (!done) break;
    }
    const now = new Date();
    await this.prisma.withTenant(tenantId, async (tx) => {
      const f = await tx.importJob.update({
        where: { id: jobId },
        data: { status: 'DONE', finishedAt: now, leaseUntil: null, updatedAt: now },
      });
      await this.audit.record(tx, {
        tenantId,
        actorUserId: f.createdBy,
        action: 'import.completed',
        entity: 'import_job',
        entityId: jobId,
        after: {
          kind: f.kind,
          fileHash: f.fileHash,
          total: f.totalRows,
          created: f.createdCount,
          updated: f.updatedCount,
          unchanged: f.unchangedCount,
          invalid: f.invalidRows,
          failed: f.failedCount,
        },
      });
    });
  }

  /** The job is still ours (not cancelled). */
  private async alive(tx: Tx, jobId: string): Promise<boolean> {
    const j = await tx.importJob.findFirst({ where: { id: jobId }, select: { status: true } });
    return !!j && (j.status === 'VALIDATING' || j.status === 'IMPORTING');
  }

  private async renew(tx: Tx, jobId: string, data: { validRows: number; invalidRows: number }) {
    await tx.importJob.update({
      where: { id: jobId },
      data: { ...data, leaseUntil: new Date(Date.now() + LEASE_MS), updatedAt: new Date() },
    });
  }

  private async finish(tenantId: string, jobId: string, data: Record<string, unknown>) {
    await this.prisma.withTenant(tenantId, (tx) =>
      tx.importJob.update({ where: { id: jobId }, data: { ...data, updatedAt: new Date() } }),
    );
  }

  private async fail(tenantId: string, jobId: string, error: string) {
    const now = new Date();
    await this.prisma.withTenant(tenantId, (tx) =>
      tx.importJob.updateMany({
        where: { id: jobId, status: { in: ['VALIDATING', 'IMPORTING', 'QUEUED'] } },
        data: { status: 'FAILED', error, finishedAt: now, leaseUntil: null, updatedAt: now },
      }),
    );
  }
}

/** One UPDATE for a chunk of row outcomes (status, errors, natural key, entity id). */
async function writeRows(
  tx: Tx,
  jobId: string,
  items: { rowNo: number; status: string; errors: unknown[]; rowKey: string | null; entityId?: string | null }[],
): Promise<void> {
  if (!items.length) return;
  const payload = JSON.stringify(
    items.map((i) => ({
      row_no: i.rowNo,
      status: i.status,
      errors: i.errors,
      row_key: i.rowKey,
      entity_id: i.entityId ?? null,
    })),
  );
  await tx.$executeRaw(Prisma.sql`
    UPDATE import_rows r
       SET status = v.status, errors = v.errors, row_key = v.row_key, entity_id = v.entity_id
      FROM jsonb_to_recordset(${payload}::jsonb) AS v(row_no int, status text, errors jsonb, row_key text, entity_id uuid)
     WHERE r.job_id = ${jobId}::uuid AND r.row_no = v.row_no`);
}
