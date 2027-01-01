import { Inject, Injectable, type OnApplicationBootstrap, type OnModuleDestroy } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import { AuditService } from '../common/audit/audit.service.js';
import { detached } from '../common/context/detached.js';
import { RequestContext } from '../common/context/request-context.js';
import { AuthzService } from '../rbac/authz.service.js';
import { grantsFor, type ScopeGrants } from '../rbac/scope.js';
import { todayIn } from '../common/dates.js';
import { logger } from '../common/logging/logger.js';
import { isRetryableDbError } from '../common/prisma-errors.js';
import { APP_CONFIG } from '../config/config.module.js';
import { type AppConfig, jobsEnabled } from '../config/config.schema.js';
import type { ImportJob } from '../generated/prisma/client.js';
import { Prisma } from '../generated/prisma/client.js';
import { PrismaService, type Tx } from '../prisma/prisma.service.js';
import { IMPORT_HANDLERS, type ImportCtx, type ImportHandler, type RawRow } from './import-handler.js';

/** Rows per chunk transaction (validation and apply). */
export const IMPORT_CHUNK = 500;
/** A VALIDATING / IMPORTING job whose lease was not renewed for this long is resumed by another tick. */
export const LEASE_MS = 5 * 60_000;
const RECOVERY_MS = 60_000;
export const MAX_ATTEMPTS = 3;
/** Longest all-or-nothing import transaction (partial=false, review H2). */
/** How often a long all-or-nothing import renews its lease */
const LEASE_RENEW_MS = 60_000;
const ATOMIC_TIMEOUT_MS = 30 * 60_000;
/** Backoff before a retry after a transient database error (attempt 1, 2, …). */
const retryDelayMs = (attempt: number) => Math.min(60_000, 2_000 * 2 ** Math.max(0, attempt - 1));

type Outcome = { rowNo: number; status: string; errors: unknown[]; rowKey: string | null; entityId?: string | null };
type Counts = {
  validRows: number;
  invalidRows: number;
  createdCount: number;
  updatedCount: number;
  unchangedCount: number;
  failedCount: number;
};
/** Why a run stops early (alive() answer other than OK). */
type Stop = 'GONE' | 'TENANT_SUSPENDED' | 'FORBIDDEN';
class StopRun extends Error {
  constructor(readonly why: Stop) {
    super(why);
  }
}
/** All-or-nothing pass found a bad row: roll the whole pass back. */
class RollbackAtomic extends Error {
  constructor(readonly outcomes: Outcome[]) {
    super('atomic import rolled back');
  }
}

/** The job the runner is working on (lease ownership, review M9). */
type Run = { tenantId: string; jobId: string; attempt: number; actorId: string; grants: ScopeGrants };

/**
 * Last statement of a transaction that saves rows: a connection hands in its counts of changed rows at most once a second,
 * so after a quick import `import_analyze` would see none and leave the table. With this they are in at the COMMIT.
 */
const handInCounts = (tx: Tx) => tx.$executeRaw`SELECT pg_stat_force_next_flush()`;

/**
 * In-process import runner (DECISIONS_LOG 2026-12-16 "import job runner"; BullMQ stays a GAPS row). Jobs run one at
 * a time per API instance, outside the request, in chunks of IMPORT_CHUNK rows — each chunk its own tenant
 * transaction — so a 50k-row file never holds one long transaction (except partial=false: one all-or-nothing
 * transaction, review H2). A claimed job carries a lease (attempt number) renewed per chunk; a crashed run is resumed
 * by the recovery tick: validation restarts, the import pass continues with the rows not yet applied.
 *
 * Review fixes (2026-12-16): every chunk re-checks that the organization is writable and the acting person is still
 * ACTIVE (security M2) and that this instance still owns the lease (`attempt`, M9) — every counter update is
 * conditional on it; transient database errors are retried with backoff up to MAX_ATTEMPTS; the scope grant travels
 * with the run, never as instance state (L18); handlers may enrich rows (geocoding) OUTSIDE the chunk transaction,
 * once per job (M10).
 */
@Injectable()
export class ImportRunner implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly queue: { tenantId: string; jobId: string }[] = [];
  private running: Promise<void> | null = null;
  private timer: NodeJS.Timeout | null = null;
  private readonly retries = new Set<NodeJS.Timeout>();
  private handlers: Map<string, ImportHandler> | null = null;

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
    if (!jobsEnabled(this.config) && this.config.NODE_ENV === 'test') return;
    this.timer = setInterval(() => void this.recover(), RECOVERY_MS);
    this.timer.unref();
    void this.recover();
  }

  async onModuleDestroy(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    for (const t of this.retries) clearTimeout(t);
    this.retries.clear();
    this.queue.length = 0;
    await this.running?.catch(() => undefined);
  }

  /** Queues a job for this instance (after upload / commit). */
  kick(tenantId: string, jobId: string): void {
    if (!this.queue.some((q) => q.jobId === jobId)) this.queue.push({ tenantId, jobId });
    // the runner goes on with jobs of other organizations: never in the context of this request
    if (!this.running) this.running = detached(() => this.drain());
  }

  /** Resolves when the queue is empty (tests, shutdown). */
  async idle(): Promise<void> {
    while (this.running) await this.running;
  }

  private async drain(): Promise<void> {
    await new Promise((r) => setImmediate(r));
    try {
      for (let next = this.queue.shift(); next; next = this.queue.shift()) {
        const box: { run: Run | null } = { run: null };
        try {
          await this.run(next.tenantId, next.jobId, box);
        } catch (e) {
          if (box.run && isRetryableDbError(e)) {
            logger.warn(
              { err: e, jobId: next.jobId, attempt: box.run.attempt },
              'import job: transient error, retrying',
            );
            await this.retryLater(box.run).catch(() => undefined);
            continue;
          }
          logger.error({ err: e, jobId: next.jobId }, 'import job crashed');
          await this.fail(next.tenantId, next.jobId, 'INTERNAL_ERROR', box.run?.attempt).catch(() => undefined);
        }
      }
    } finally {
      this.running = null;
    }
  }

  /**
   * Transient failure: the lease is shortened to the backoff, so this instance (timer) or the recovery tick of any
   * instance resumes the job; claim() refuses past MAX_ATTEMPTS (FAILED MAX_ATTEMPTS).
   */
  private async retryLater(run: Run): Promise<void> {
    const delay = retryDelayMs(run.attempt);
    await this.prisma.withTenant(run.tenantId, (tx) =>
      tx.importJob.updateMany({
        where: { id: run.jobId, attempt: run.attempt, status: { in: ['VALIDATING', 'IMPORTING'] } },
        data: { leaseUntil: new Date(Date.now() + delay), updatedAt: new Date() },
      }),
    );
    const t = setTimeout(() => {
      this.retries.delete(t);
      this.kick(run.tenantId, run.jobId);
    }, delay + 50);
    t.unref();
    this.retries.add(t);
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
          data: { status: 'FAILED', error: 'MAX_ATTEMPTS', finishedAt: now, leaseUntil: null, updatedAt: now },
        });
        return null;
      }
      const upd = await tx.importJob.updateMany({
        where: { id: jobId, status: j.status, attempt: j.attempt },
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

  /** Who acts for the job: the person who committed it, else the uploader (security L7: both are kept). */
  static actorOf(j: Pick<ImportJob, 'createdBy' | 'committedBy'>): string {
    return j.committedBy ?? j.createdBy;
  }

  private ctxFor(tx: Tx, j: ImportJob, today: string, run: Run): ImportCtx {
    const o = (j.options ?? {}) as { actor?: { sessionId?: string; tenantCode?: string } };
    return {
      tx,
      tenantId: j.tenantId,
      actor: {
        tenantId: j.tenantId,
        userId: run.actorId,
        sessionId: o.actor?.sessionId ?? '',
        tenantCode: o.actor?.tenantCode ?? '',
      },
      visible: { actorId: run.actorId, grants: run.grants },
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

  /**
   * Handler enrichment (geocoding, review M10) OUTSIDE any transaction; the patches are merged into the rows (and
   * persisted by the chunk transaction, so the next pass / a resumed run never repeats the work).
   */
  private async enrich(h: ImportHandler, state: unknown, rows: RawRow[]): Promise<Map<number, Record<string, string>>> {
    if (!h.enrich) return new Map();
    const patches = await h.enrich(state, rows);
    for (const r of rows) {
      const p = patches.get(r.rowNo);
      if (p) r.data = { ...r.data, ...p };
    }
    return patches;
  }

  async run(tenantId: string, jobId: string, box: { run: Run | null } = { run: null }): Promise<void> {
    const j = await this.claim(tenantId, jobId);
    if (!j) return;
    const h = this.handler(j.kind);
    const actorId = ImportRunner.actorOf(j);
    // The actor's CURRENT state (never a snapshot): organization writable, person ACTIVE and still holding the kind's
    // permission (security M2). Every chunk then runs with the actor's per-permission scopes (CR-006) in a request
    // context, so the services reused by the handlers apply the same scope rules as the API.
    const tenant = await this.prisma.client.tenant.findUnique({ where: { id: tenantId } });
    if (!tenant) return;
    if (!writable(tenant.status)) {
      await this.fail(tenantId, jobId, 'TENANT_SUSPENDED', j.attempt);
      return;
    }
    const user = await this.prisma.withTenant(tenantId, (tx) =>
      tx.user.findFirst({ where: { id: actorId }, select: { status: true } }),
    );
    if (user?.status !== 'ACTIVE') {
      await this.fail(tenantId, jobId, 'FORBIDDEN', j.attempt);
      return;
    }
    const authz = await this.prisma.withTenant(tenantId, (tx) => this.authz.resolve(tx, tenant, actorId));
    if (!authz.permissions.has(h.permission)) {
      await this.fail(tenantId, jobId, 'FORBIDDEN', j.attempt);
      return;
    }
    const run: Run = { tenantId, jobId, attempt: j.attempt, actorId, grants: grantsFor(authz.scopes, [h.permission]) };
    box.run = run;
    const o = (j.options ?? {}) as { actor?: { sessionId?: string; tenantCode?: string } };
    try {
      await RequestContext.run(
        {
          requestId: `import:${jobId}`,
          tenantId,
          tenantCode: tenant.code,
          userId: actorId,
          sessionId: o.actor?.sessionId,
          channel: 'WEB',
          dataScope: authz.dataScope,
          scopes: authz.scopes,
          roleKeys: authz.roles.map((r) => r.key),
        },
        () => this.process(j, h, run),
      );
    } catch (e) {
      if (!(e instanceof StopRun)) throw e;
      if (e.why !== 'GONE') await this.fail(tenantId, jobId, e.why, run.attempt);
    }
  }

  /**
   * The job is still ours: status running, our attempt (lease), organization writable, actor ACTIVE. Throws StopRun
   * otherwise (GONE = cancelled / taken over by another instance).
   */
  private async alive(tx: Tx, run: Run): Promise<void> {
    const [row] = await tx.$queryRaw<{ status: string; attempt: number; tenant: string; actor: string | null }[]>`
      SELECT j.status, j.attempt, t.status::text AS tenant,
             (SELECT u.status::text FROM users u WHERE u.id = ${run.actorId}::uuid) AS actor
        FROM import_jobs j JOIN tenants t ON t.id = j.tenant_id
       WHERE j.id = ${run.jobId}::uuid`;
    if (!row || !['VALIDATING', 'IMPORTING'].includes(row.status) || row.attempt !== run.attempt)
      throw new StopRun('GONE');
    if (!writable(row.tenant)) throw new StopRun('TENANT_SUSPENDED');
    if (row.actor !== 'ACTIVE') throw new StopRun('FORBIDDEN');
  }

  /** Job update only while the lease is ours (review M9); a lost lease stops the run. */
  private async own(tx: Tx, run: Run, data: Prisma.ImportJobUpdateManyMutationInput): Promise<void> {
    const n = await tx.importJob.updateMany({
      where: { id: run.jobId, attempt: run.attempt },
      data: { ...data, updatedAt: new Date() },
    });
    if (!n.count) throw new StopRun('GONE');
  }

  private async process(j: ImportJob, h: ImportHandler, run: Run) {
    const { tenantId, jobId } = run;
    const tz = await this.prisma.client.tenant.findUnique({ where: { id: tenantId }, select: { timezone: true } });
    const today = todayIn(tz?.timezone ?? 'Asia/Kolkata');
    const opts = { timeoutMs: 120_000 };

    // ── validation pass (preview, or an all-or-nothing commit) ──
    if (j.status === 'VALIDATING' && (j.mode === 'PREVIEW' || !j.partial)) {
      await this.prisma.withTenant(tenantId, async (tx) => {
        await this.alive(tx, run);
        await tx.importRow.updateMany({ where: { jobId }, data: { status: 'PENDING', errors: [], rowKey: null } });
      });
      let state = await this.prisma.withTenant(tenantId, (tx) => h.prepare(this.ctxFor(tx, j, today, run)), opts);
      let valid = 0;
      let invalid = 0;
      for (let after = 0; ;) {
        const rows = await this.prisma.withTenant(tenantId, (tx) => this.rowsOf(tx, jobId, after, null));
        if (!rows.length) break;
        const patches = await this.enrich(h, state, rows);
        await this.prisma.withTenant(
          tenantId,
          async (tx) => {
            await this.alive(tx, run);
            await writeData(tx, jobId, patches);
            const res = await h.validate(this.ctxFor(tx, j, today, run), state, rows);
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
            await this.own(tx, run, {
              validRows: valid,
              invalidRows: invalid,
              leaseUntil: new Date(Date.now() + LEASE_MS),
            });
          },
          opts,
        );
        after = rows[rows.length - 1]!.rowNo;
      }
      state = undefined;
      const now = new Date();
      if (j.mode === 'PREVIEW') {
        await this.finish(run, { status: 'PREVIEW_READY', validatedAt: now, leaseUntil: null });
        return;
      }
      if (invalid > 0) {
        await this.finish(run, {
          status: 'FAILED',
          error: 'INVALID_ROWS',
          validatedAt: now,
          finishedAt: now,
          leaseUntil: null,
        });
        return;
      }
      // Review M1: the import pass counts again from zero (validRows was the validation total)
      await this.prisma.withTenant(tenantId, (tx) =>
        this.own(tx, run, { status: 'IMPORTING', validatedAt: now, validRows: 0, invalidRows: 0 }),
      );
    } else if (j.status === 'VALIDATING') {
      await this.prisma.withTenant(tenantId, async (tx) => {
        await this.alive(tx, run);
        await tx.importRow.updateMany({ where: { jobId }, data: { status: 'PENDING', errors: [], rowKey: null } });
        await this.own(tx, run, { status: 'IMPORTING', validRows: 0, invalidRows: 0 });
      });
    }

    // ── import pass ──
    if (j.partial) await this.importChunked(j, h, run, today);
    else if (!(await this.importAtomic(j, h, run, today))) return;
    await this.refreshStatistics(run);
    const now = new Date();
    await this.prisma.withTenant(tenantId, async (tx) => {
      await this.own(tx, run, { status: 'DONE', finishedAt: now, leaseUntil: null });
      const f = await tx.importJob.findUniqueOrThrow({ where: { id: jobId } });
      await this.audit.record(tx, {
        tenantId,
        actorUserId: run.actorId,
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
          uploadedBy: f.createdBy,
          committedBy: f.committedBy,
        },
      });
    });
  }

  /** Validate + apply one chunk inside `tx`: outcomes + counts. */
  private async applyChunk(
    tx: Tx,
    j: ImportJob,
    h: ImportHandler,
    run: Run,
    today: string,
    state: unknown,
    rows: RawRow[],
  ): Promise<{ outcomes: Outcome[]; counts: Counts }> {
    const ctx = this.ctxFor(tx, j, today, run);
    const checked = await h.validate(ctx, state, rows);
    const bad = new Map(checked.filter((c) => c.errors.length).map((c) => [c.rowNo, c]));
    const keys = new Map(checked.map((c) => [c.rowNo, c.rowKey]));
    const good = rows.filter((r) => !bad.has(r.rowNo));
    const applied = good.length ? await h.apply(ctx, state, good) : [];
    const counts: Counts = {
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
    const outcomes: Outcome[] = [
      ...[...bad.values()].map((b) => ({ rowNo: b.rowNo, status: 'INVALID', errors: b.errors, rowKey: b.rowKey })),
      ...applied.map((a) => ({
        rowNo: a.rowNo,
        status: a.status,
        errors: a.errors ?? [],
        rowKey: keys.get(a.rowNo) ?? null,
        entityId: a.entityId ?? null,
      })),
    ];
    return { outcomes, counts };
  }

  /** Partial import: each chunk its own transaction (rows not yet applied). */
  private async importChunked(j: ImportJob, h: ImportHandler, run: Run, today: string) {
    const { tenantId, jobId } = run;
    const opts = { timeoutMs: 120_000 };
    const state = await this.prisma.withTenant(tenantId, (tx) => h.prepare(this.ctxFor(tx, j, today, run)), opts);
    for (let after = 0; ;) {
      const rows = await this.prisma.withTenant(tenantId, (tx) => this.rowsOf(tx, jobId, after, ['PENDING', 'VALID']));
      if (!rows.length) break;
      const patches = await this.enrich(h, state, rows);
      await this.prisma.withTenant(
        tenantId,
        async (tx) => {
          await this.alive(tx, run);
          await writeData(tx, jobId, patches);
          const { outcomes, counts } = await this.applyChunk(tx, j, h, run, today, state, rows);
          await writeRows(tx, jobId, outcomes);
          await this.own(tx, run, { ...increments(counts), leaseUntil: new Date(Date.now() + LEASE_MS) });
          await handInCounts(tx);
        },
        opts,
      );
      after = rows[rows.length - 1]!.rowNo;
    }
  }

  /**
   * All-or-nothing import (partial=false, review H2): every chunk in ONE transaction; the first invalid / failed row
   * rolls everything back (job FAILED INVALID_ROWS, those rows' outcomes kept, nothing written). The lease is renewed
   * beside it (keepLease): the transaction never waits for another connection. False = rolled back.
   */
  private async importAtomic(j: ImportJob, h: ImportHandler, run: Run, today: string): Promise<boolean> {
    const { tenantId, jobId } = run;
    const release = this.keepLease(run);
    try {
      await this.prisma.withTenant(
        tenantId,
        async (tx) => {
          // one all-or-nothing import per organization and kind at a time
          await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`import:${tenantId}:${j.kind}`}))`;
          const state = await h.prepare(this.ctxFor(tx, j, today, run));
          const total: Counts = {
            validRows: 0,
            invalidRows: 0,
            createdCount: 0,
            updatedCount: 0,
            unchangedCount: 0,
            failedCount: 0,
          };
          let after = 0;
          for (;;) {
            const rows = await this.rowsOf(tx, jobId, after, ['PENDING', 'VALID']);
            if (!rows.length) break;
            const patches = await this.enrich(h, state, rows);
            await this.alive(tx, run);
            await writeData(tx, jobId, patches);
            const { outcomes, counts } = await this.applyChunk(tx, j, h, run, today, state, rows);
            if (counts.invalidRows || counts.failedCount)
              throw new RollbackAtomic(outcomes.filter((o) => o.status === 'INVALID' || o.status === 'FAILED'));
            await writeRows(tx, jobId, outcomes);
            for (const k of Object.keys(total) as (keyof Counts)[]) total[k] += counts[k];
            after = rows[rows.length - 1]!.rowNo;
          }
          // no open rows: an earlier attempt saved everything but got no answer to its COMMIT; its counts are right
          await this.own(tx, run, after ? { ...total } : {});
          await handInCounts(tx);
        },
        { timeoutMs: ATOMIC_TIMEOUT_MS },
      );
      return true;
    } catch (e) {
      await release();
      if (!(e instanceof RollbackAtomic)) throw e;
      const now = new Date();
      await this.prisma.withTenant(tenantId, async (tx) => {
        await writeRows(tx, jobId, e.outcomes);
        await this.own(tx, run, {
          status: 'FAILED',
          error: 'INVALID_ROWS',
          invalidRows: e.outcomes.filter((o) => o.status === 'INVALID').length,
          failedCount: e.outcomes.filter((o) => o.status === 'FAILED').length,
          validRows: 0,
          createdCount: 0,
          updatedCount: 0,
          unchangedCount: 0,
          finishedAt: now,
          leaseUntil: null,
        });
      });
      return false;
    } finally {
      await release();
    }
  }

  /**
   * Renews the lease of a run in short transactions of its own until the returned function is called. Started outside
   * the long transaction, which does not wait for it. A lost lease ends the renewals; the run notices it itself (alive,
   * own).
   */
  private keepLease(run: Run): () => Promise<void> {
    let last: Promise<void> = Promise.resolve();
    const renew = () =>
      this.prisma
        .withTenant(run.tenantId, (tx) => this.own(tx, run, { leaseUntil: new Date(Date.now() + LEASE_MS) }))
        .catch((e: unknown) => {
          if (e instanceof StopRun) clearInterval(timer);
          else logger.warn({ err: e, jobId: run.jobId }, 'import lease not renewed');
        });
    const timer = setInterval(() => {
      last = last.then(renew);
    }, LEASE_RENEW_MS);
    timer.unref();
    return async () => {
      clearInterval(timer);
      await last;
    };
  }

  /**
   * Statistics of the tables that a large import filled (import_analyze, migration 20270307200000), before the job says
   * DONE: a new organization is expected with one row until then, and its lists time out. In a statement of its own, as
   * ANALYZE keeps its lock to the end of a transaction. Everything is imported already: a failure only costs time later.
   */
  private async refreshStatistics(run: Run): Promise<void> {
    await this.prisma.client.$queryRaw`SELECT import_analyze()`.catch((e: unknown) => {
      logger.warn({ err: e, jobId: run.jobId }, 'statistics after an import not refreshed');
    });
  }

  private async finish(run: Run, data: Prisma.ImportJobUpdateManyMutationInput) {
    await this.prisma.withTenant(run.tenantId, (tx) => this.own(tx, run, data));
  }

  /** FAILED with `error` (only while `attempt` — when given — is still ours). */
  private async fail(tenantId: string, jobId: string, error: string, attempt?: number) {
    const now = new Date();
    await this.prisma.withTenant(tenantId, (tx) =>
      tx.importJob.updateMany({
        where: {
          id: jobId,
          status: { in: ['VALIDATING', 'IMPORTING', 'QUEUED'] },
          ...(attempt !== undefined ? { attempt } : {}),
        },
        data: { status: 'FAILED', error, finishedAt: now, leaseUntil: null, updatedAt: now },
      }),
    );
  }
}

/** Same rule as the organization-status guard: SUSPENDED / EXPIRED / ARCHIVED organizations take no writes. */
function writable(status: string): boolean {
  return status === 'ACTIVE' || status === 'TRIAL';
}

const increments = (c: Counts) => ({
  validRows: { increment: c.validRows },
  invalidRows: { increment: c.invalidRows },
  createdCount: { increment: c.createdCount },
  updatedCount: { increment: c.updatedCount },
  unchangedCount: { increment: c.unchangedCount },
  failedCount: { increment: c.failedCount },
});

/** Persists enrichment patches (keys starting with `_`) into the rows' data. */
async function writeData(tx: Tx, jobId: string, patches: Map<number, Record<string, string>>): Promise<void> {
  if (!patches.size) return;
  const payload = JSON.stringify([...patches].map(([rowNo, data]) => ({ row_no: rowNo, data })));
  await tx.$executeRaw(Prisma.sql`
    UPDATE import_rows r SET data = r.data || v.data
      FROM jsonb_to_recordset(${payload}::jsonb) AS v(row_no int, data jsonb)
     WHERE r.job_id = ${jobId}::uuid AND r.row_no = v.row_no`);
}

/** One UPDATE for a chunk of row outcomes (status, errors, natural key, entity id). */
async function writeRows(tx: Tx, jobId: string, items: Outcome[]): Promise<void> {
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
