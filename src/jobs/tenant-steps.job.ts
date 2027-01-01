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
   * It never gets a day that has not begun for the organization (see `runTenant`). EVERY step that deletes by its day
   * carries this mark (phase11-retention-status looks at all registered steps).
   */
  retention?: true;
  /**
   * Long work that nobody waits for (the KPI backfill, B3d review): in a run of the job it runs only after the other
   * steps of EVERY organization, and all organizations share one {@link StepRound} (one budget for the whole round).
   */
  late?: true;
  /**
   * Work for people at a time of day that must not wait behind other organizations (the shortfall look at 08:00): in a
   * run of the job it runs after the other steps of every organization, with a {@link StepRound} of its own shared by
   * all organizations, which take turns as for `late` (whoever got no turn begins the next round).
   */
  ownRound?: true;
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
  /** the same for each step with a round of its own */
  private readonly ownFrom = new Map<string, { at?: string; worked: boolean }>();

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
   * A day given by hand may not have begun for an organization west of the server: a `retention` step then gets the
   * organization's own today, or it would delete a day too early (P11-B218 (6)).
   */
  async runTenant(
    tenantId: string,
    o: {
      day?: IsoDay;
      hhmm?: string;
      now?: Date;
      only?: string[];
      scheduled?: boolean;
      pass?: 'work' | 'late' | 'own';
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
    const own = todayIn(t.timezone, now);
    const day = o.day ?? own;
    const begun = day < own ? day : own;
    const hhmm = o.hhmm ?? localHhMm(t.timezone, now);
    const operating = isTenantOperating(t.status);
    const modules = new Set(operating ? await this.entitlements.enabledModules(tenantId) : []);
    for (const s of [...this.steps].sort((a, b) => a.order - b.order)) {
      if (o.only && !o.only.includes(s.key)) continue;
      if (o.pass && o.pass !== (s.late ? 'late' : s.ownRound ? 'own' : 'work')) continue;
      if (!operating && !s.retention) continue;
      if (s.modules?.some((m) => !modules.has(m))) {
        totals.stepsSkipped = (totals.stepsSkipped ?? 0) + 1;
        continue;
      }
      const lk = `${tenantId}:${s.key}`;
      const at = s.retention ? begun : day;
      if (o.scheduled && s.everyMinutes && (this.lastRun.get(lk) ?? 0) > now.getTime() - s.everyMinutes * 60_000)
        continue;
      try {
        const inTx: StepTx = (fn) => this.prisma.withTenant(tenantId, fn, { timeoutMs: 600_000 });
        const r = s.runChunked
          ? await s.runChunked(inTx, tenantId, at, hhmm, now, round)
          : await inTx((tx) => s.run!(tx, tenantId, at, hhmm, now));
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
      // the turns (`lateFrom`, `ownFrom`) go round this list: it needs the same order every time
      orderBy: { id: 'asc' },
    });
    const totals: Record<string, number> = {};
    let attempted = 0;
    let failed = 0;
    let skipped = 0;
    const late = this.steps.some((s) => s.late);
    const own = [...this.steps].filter((s) => s.ownRound).sort((a, b) => a.order - b.order);
    // first the work of every organization, then the late steps of all of them with one budget (B3d review): today's
    // figures of the last organization never wait behind the backfill of the first; then each step with a round of its
    // own, every organization in turn
    type Pass = { pass?: 'work' | 'late' | 'own'; only?: string[]; round: StepRound; from?: string; worked: boolean };
    const passes: Pass[] =
      late || own.length
        ? [
            { pass: 'work', round: { startedMs: performance.now() }, worked: false },
            ...(late
              ? [{ pass: 'late' as const, round: { startedMs: 0 }, from: this.lateFrom, worked: this.lateWorked }]
              : []),
            ...own.map((s) => ({
              pass: 'own' as const,
              only: [s.key],
              round: { startedMs: 0 },
              from: this.ownFrom.get(s.key)?.at,
              worked: !!this.ownFrom.get(s.key)?.worked,
            })),
          ]
        : [{ round: { startedMs: performance.now() }, worked: false }];
    for (const p of passes) {
      const turns = p.pass === 'late' || p.pass === 'own';
      let list = tenants;
      if (turns) {
        p.round.startedMs = performance.now();
        const at = p.from ? tenants.findIndex((t) => t.id === p.from) : -1;
        const k = at < 0 ? 0 : (at + (p.worked ? 1 : 0)) % tenants.length;
        if (k > 0) list = [...tenants.slice(k), ...tenants.slice(0, k)];
      }
      for (const t of list) {
        if (!turns) attempted++;
        try {
          const r = await this.prisma.withSessionLock(`${this.key}:${t.id}`, () =>
            this.runTenant(t.id, {
              day: ctx.asOfFixed ? ctx.asOf : undefined,
              scheduled: ctx.trigger === 'SCHEDULE',
              pass: p.pass,
              only: p.only,
              round: p.round,
            }),
          );
          if (!r.locked) {
            if (!turns) skipped++;
            continue;
          }
          for (const [k, v] of Object.entries(r.value)) totals[k] = (totals[k] ?? 0) + v;
          if (r.value.stepsFailed && !turns) failed++;
        } catch (err) {
          if (!turns) failed++;
          logger.error({ err, tenantId: t.id, job: this.key }, 'job failed for organization');
        }
      }
      // a manual run for one organization is no round of all of them: the turn stays as the last full round left it
      if (ctx.tenantId) continue;
      if (p.pass === 'late') {
        this.lateFrom = p.round.stoppedAt;
        this.lateWorked = !!p.round.stoppedWorked;
      }
      if (p.pass === 'own') this.ownFrom.set(p.only![0]!, { at: p.round.stoppedAt, worked: !!p.round.stoppedWorked });
    }
    return { organizations: tenants.length, attempted, failed, skipped, ...totals };
  }
}
