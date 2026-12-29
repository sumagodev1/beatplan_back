import { todayIn, type IsoDay } from '../common/dates.js';
import { logger } from '../common/logging/logger.js';
import type { PrismaService, Tx } from '../prisma/prisma.service.js';
import type { EntitlementService } from '../saas/entitlement.service.js';
import { isTenantOperating } from '../tenancy/tenant-access.js';
import type { JobContext, ScheduledJob } from './scheduled-job.js';

/**
 * One step of a per-organization job (the Phase 8 pattern, PHASE9_CONTRACT §10.4): its own transaction (RLS), run in
 * `order`, skipped while one of its `modules` is off or the organization does not operate (but see `retention`), failures isolated (logged + counted, the next steps still run).
 * `everyMinutes`: scheduled runs skip the step until that long after its last run for the organization (manual runs
 * and tests run every step).
 */
export type TenantStep = {
  key: string;
  order: number;
  modules?: string[];
  everyMinutes?: number;
  /**
   * Deletes only what a promised period is over for (P11-K56): such a step runs for every organization, whatever its
   * status, its modules and its subscription. All other steps are work for people: only where the organization operates.
   */
  retention?: true;
  /**
   * Long work that nobody waits for (the KPI backfill, B3d review): in a run of the job it runs only after the other
   * steps of EVERY organization, and all organizations share one {@link StepRound} (one budget for the whole round).
   */
  late?: true;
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
    round: StepRound,
  ) => Promise<Record<string, number>>;
};

/**
 * Shared by the late steps of all organizations in one run of the job: when they began (performance.now()), whether one
 * of them has worked yet (the first always may, even on a spent budget), and the organization where the budget ran out:
 * the next round begins with it when it got no work done (`stoppedWorked` false), else with the one after it, so the
 * organizations really take turns (B3d code review).
 */
export type StepRound = { startedMs: number; worked?: boolean; stoppedAt?: string; stoppedWorked?: boolean };

/** Runs `fn` in a new transaction of the step's organization (RLS tenant set). */
export type StepTx = <T>(fn: (tx: Tx) => Promise<T>) => Promise<T>;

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
  /** the organization where the late steps of the last round ran out of budget, and whether it worked in that round */
  private lateFrom: string | undefined;
  private lateWorked = false;

  constructor(
    protected readonly prisma: PrismaService,
    protected readonly entitlements: EntitlementService,
  ) {}

  addStep(step: TenantStep): void {
    if (step.retention && step.modules)
      throw new Error(`${this.key}.${step.key}: retention does not depend on a module`);
    this.steps.push(step);
  }

  stepKeys(): string[] {
    return [...this.steps].sort((a, b) => a.order - b.order).map((s) => s.key);
  }

  /** Steps that delete after a promised period */
  retentionKeys(): string[] {
    const keys = new Set(this.steps.filter((s) => s.retention).map((s) => s.key));
    return this.stepKeys().filter((k) => keys.has(k));
  }

  /**
   * Every step for one organization (manual runs, tests). `only` limits to some step keys; `now` / `day` / `hhmm`
   * simulate another moment (tests). `pass`: only the steps that are not late (`work`) or only the late ones (`late`);
   * without it all of them, in order. `round`: the budget of the late steps (a new one without it).
   */
  async runTenant(
    tenantId: string,
    o: {
      day?: IsoDay;
      hhmm?: string;
      now?: Date;
      only?: string[];
      scheduled?: boolean;
      pass?: 'work' | 'late';
      round?: StepRound;
    } = {},
  ): Promise<Record<string, number>> {
    const round = o.round ?? { startedMs: performance.now() };
    const totals: Record<string, number> = {};
    const t = await this.prisma.client.tenant.findUniqueOrThrow({
      where: { id: tenantId },
      select: { timezone: true, status: true },
    });
    const now = o.now ?? new Date();
    const day = o.day ?? todayIn(t.timezone, now);
    const hhmm = o.hhmm ?? localHhMm(t.timezone, now);
    const operating = isTenantOperating(t.status);
    const modules = new Set(operating ? await this.entitlements.enabledModules(tenantId) : []);
    for (const s of [...this.steps].sort((a, b) => a.order - b.order)) {
      if (o.only && !o.only.includes(s.key)) continue;
      if (o.pass && (o.pass === 'late') !== !!s.late) continue;
      if (!operating && !s.retention) continue;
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
          ? await s.runChunked(inTx, tenantId, day, hhmm, now, round)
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
    const tenants = await this.prisma.client.tenant.findMany({
      where: {
        // a job with retention steps visits every organization; runTenant leaves out the other steps
        ...(this.steps.some((s) => s.retention) ? {} : { status: { in: ['ACTIVE', 'TRIAL'] } }),
        ...(ctx.tenantId ? { id: ctx.tenantId } : {}),
      },
      select: { id: true },
    });
    const totals: Record<string, number> = {};
    let attempted = 0;
    let failed = 0;
    let skipped = 0;
    const late = this.steps.some((s) => s.late);
    // first the work of every organization, then the late steps of all of them with one budget (B3d review): today's
    // figures of the last organization never wait behind the backfill of the first
    const passes: ('work' | 'late' | undefined)[] = late ? ['work', 'late'] : [undefined];
    const round: StepRound = { startedMs: performance.now() };
    for (const pass of passes) {
      let list = tenants;
      if (pass === 'late') {
        round.startedMs = performance.now();
        const at = this.lateFrom ? tenants.findIndex((t) => t.id === this.lateFrom) : -1;
        const k = at < 0 ? 0 : (at + (this.lateWorked ? 1 : 0)) % tenants.length;
        if (k > 0) list = [...tenants.slice(k), ...tenants.slice(0, k)];
      }
      for (const t of list) {
        if (pass !== 'late') attempted++;
        try {
          const r = await this.prisma.withSessionLock(`${this.key}:${t.id}`, () =>
            this.runTenant(t.id, {
              day: ctx.asOfFixed ? ctx.asOf : undefined,
              scheduled: ctx.trigger === 'SCHEDULE',
              pass,
              round,
            }),
          );
          if (!r.locked) {
            if (pass !== 'late') skipped++;
            continue;
          }
          for (const [k, v] of Object.entries(r.value)) totals[k] = (totals[k] ?? 0) + v;
          if (r.value.stepsFailed && pass !== 'late') failed++;
        } catch (err) {
          if (pass !== 'late') failed++;
          logger.error({ err, tenantId: t.id, job: this.key }, 'job failed for organization');
        }
      }
    }
    if (late) {
      this.lateFrom = round.stoppedAt;
      this.lateWorked = !!round.stoppedWorked;
    }
    return { organizations: tenants.length, attempted, failed, skipped, ...totals };
  }
}
