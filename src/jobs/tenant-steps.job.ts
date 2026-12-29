import { todayIn, type IsoDay } from '../common/dates.js';
import { logger } from '../common/logging/logger.js';
import type { TenantStatus } from '../generated/prisma/enums.js';
import type { PrismaService, Tx } from '../prisma/prisma.service.js';
import type { EntitlementService } from '../saas/entitlement.service.js';
import type { JobContext, ScheduledJob } from './scheduled-job.js';

/**
 * One step of a per-organization job (the Phase 8 pattern, PHASE9_CONTRACT §10.4): its own transaction (RLS), run in
 * `order`, skipped while one of its `modules` is off, failures isolated (logged + counted, the next steps still run).
 * `everyMinutes`: scheduled runs skip the step until that long after its last run for the organization (manual runs
 * and tests run every step).
 */
export type TenantStep = {
  key: string;
  order: number;
  modules?: string[];
  everyMinutes?: number;
  /** Also for suspended, expired and closed organizations (scheduled runs): deleting data at its end of life. */
  anyStatus?: boolean;
  /** the whole step in one transaction */
  run?: (tx: Tx, tenantId: string, day: IsoDay, nowHhMm: string, now: Date) => Promise<Record<string, number>>;
  /**
   * Large steps (10 000 employees, review M14): the step opens its own short transactions (RLS tenant) through
   * `inTx`, typically one per chunk of ~500 employees, so one slow organization never holds a long transaction.
   */
  runChunked?: (
    inTx: StepTx,
    tenantId: string,
    day: IsoDay,
    nowHhMm: string,
    now: Date,
  ) => Promise<Record<string, number>>;
};

/** Runs `fn` in a new transaction of the step's organization (RLS tenant set). */
export type StepTx = <T>(fn: (tx: Tx) => Promise<T>) => Promise<T>;

const WORKING: ReadonlySet<TenantStatus> = new Set<TenantStatus>(['ACTIVE', 'TRIAL']);

/** Size of one chunk of a chunked step (employees / rows per transaction). */
export const STEP_CHUNK = 500;

export const localHhMm = (tz: string, at = new Date()) =>
  new Intl.DateTimeFormat('en-GB', { timeZone: tz, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(at);

/** Base of the Phase 9 per-organization jobs (field.maintenance, files.maintenance, leave.accrual, tracking.maintenance). */
export abstract class TenantStepsJob implements ScheduledJob {
  abstract readonly key: string;
  abstract readonly description: string;
  abstract readonly runAt: string;
  readonly repeatEveryMinutes?: number;
  protected readonly steps: TenantStep[] = [];
  private readonly lastRun = new Map<string, number>();

  constructor(
    protected readonly prisma: PrismaService,
    protected readonly entitlements: EntitlementService,
  ) {}

  addStep(step: TenantStep): void {
    this.steps.push(step);
  }

  stepKeys(): string[] {
    return [...this.steps].sort((a, b) => a.order - b.order).map((s) => s.key);
  }

  /**
   * Every step for one organization (manual runs, tests). `only` limits to some step keys; `now` / `day` / `hhmm`
   * simulate another moment (tests).
   */
  async runTenant(
    tenantId: string,
    o: { day?: IsoDay; hhmm?: string; now?: Date; only?: string[]; scheduled?: boolean } = {},
  ): Promise<Record<string, number>> {
    const totals: Record<string, number> = {};
    const t = await this.prisma.client.tenant.findUniqueOrThrow({
      where: { id: tenantId },
      select: { timezone: true },
    });
    const now = o.now ?? new Date();
    const day = o.day ?? todayIn(t.timezone, now);
    const hhmm = o.hhmm ?? localHhMm(t.timezone, now);
    const modules = new Set(await this.entitlements.enabledModules(tenantId));
    for (const s of [...this.steps].sort((a, b) => a.order - b.order)) {
      if (o.only && !o.only.includes(s.key)) continue;
      if (s.modules?.some((m) => !modules.has(m))) {
        totals.stepsSkipped = (totals.stepsSkipped ?? 0) + 1;
        continue;
      }
      const lk = `${tenantId}:${s.key}`;
      if (o.scheduled && s.everyMinutes && (this.lastRun.get(lk) ?? 0) > now.getTime() - s.everyMinutes * 60_000)
        continue;
      try {
        const inTx: StepTx = (fn) => this.prisma.withTenant(tenantId, fn, { timeoutMs: 600_000 });
        const r = s.runChunked
          ? await s.runChunked(inTx, tenantId, day, hhmm, now)
          : await inTx((tx) => s.run!(tx, tenantId, day, hhmm, now));
        this.lastRun.set(lk, now.getTime());
        for (const [k, v] of Object.entries(r)) totals[k] = (totals[k] ?? 0) + v;
      } catch (err) {
        totals.stepsFailed = (totals.stepsFailed ?? 0) + 1;
        logger.error({ err, tenantId, job: this.key, step: s.key }, 'job step failed');
      }
    }
    return totals;
  }

  async run(ctx: JobContext): Promise<Record<string, unknown>> {
    const always = this.steps.filter((s) => s.anyStatus).map((s) => s.key);
    const tenants = await this.prisma.client.tenant.findMany({
      where: {
        ...(always.length ? {} : { status: { in: [...WORKING] } }),
        ...(ctx.tenantId ? { id: ctx.tenantId } : {}),
      },
      select: { id: true, status: true },
    });
    const totals: Record<string, number> = {};
    let attempted = 0;
    let failed = 0;
    let skipped = 0;
    for (const t of tenants) {
      attempted++;
      try {
        const r = await this.prisma.withSessionLock(`${this.key}:${t.id}`, () =>
          this.runTenant(t.id, {
            day: ctx.asOfFixed ? ctx.asOf : undefined,
            scheduled: ctx.trigger === 'SCHEDULE',
            only: WORKING.has(t.status) ? undefined : always,
          }),
        );
        if (!r.locked) {
          skipped++;
          continue;
        }
        for (const [k, v] of Object.entries(r.value)) totals[k] = (totals[k] ?? 0) + v;
        if (r.value.stepsFailed) failed++;
      } catch (err) {
        failed++;
        logger.error({ err, tenantId: t.id, job: this.key }, 'job failed for organization');
      }
    }
    return { organizations: tenants.length, attempted, failed, skipped, ...totals };
  }
}
