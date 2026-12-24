import { Injectable } from '@nestjs/common';
import type { z } from 'zod';
import type { AuthContext } from '../common/decorators/auth-context.js';
import { addDays, dateToDay, dayToDate, todayIn, type IsoDay } from '../common/dates.js';
import { invalid } from '../common/errors/app-error.js';
import type { PeriodsGenerateRequest, PeriodsQuery } from '../contracts/planning.js';
import { Prisma, type PlanningPeriod } from '../generated/prisma/client.js';
import { OrgSetupService } from '../org-setup/org-setup.service.js';
import { PrismaService, type Tx } from '../prisma/prisma.service.js';
import { eachDay, periodBounds, periodLabel, type PeriodKind } from './period-math.js';

type In<T extends z.ZodType> = z.output<T>;
const KINDS: PeriodKind[] = ['MONTH', 'WEEK', 'DAY'];

export function periodView(p: PlanningPeriod) {
  const start = dateToDay(p.startDate);
  return {
    id: p.id,
    kind: p.kind as PeriodKind,
    startDate: start,
    endDate: dateToDay(p.endDate),
    parentId: p.parentId,
    status: p.status as 'OPEN' | 'CLOSED',
    label: periodLabel(p.kind as PeriodKind, start),
    closedAt: p.closedAt?.toISOString() ?? null,
    closedBy: p.closedBy,
    version: p.version,
  };
}

/**
 * Planning periods (PHASE8_CONTRACT §1 / §11.1): MONTH → WEEK → DAY of the organization calendar (week start from org
 * settings). Generated idempotently (INSERT … ON CONFLICT DO NOTHING) for the planning horizon by the daily job, when
 * periods are listed and today has none yet, and on demand when a plan needs its period.
 */
@Injectable()
export class PeriodsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly orgSetup: OrgSetupService,
  ) {}

  /** The period of `kind` containing `day` (and its parents), created when missing. */
  async ensure(tx: Tx, tenantId: string, kind: PeriodKind, day: IsoDay, weekStart?: number): Promise<PlanningPeriod> {
    const ws = weekStart ?? (await this.orgSetup.settingsOf(tx, tenantId)).weekStart;
    await this.generateRange(tx, tenantId, day, day, ws);
    const { start } = periodBounds(kind, day, ws);
    return tx.planningPeriod.findFirstOrThrow({ where: { kind, startDate: dayToDate(start) } });
  }

  /**
   * Creates every MONTH / WEEK / DAY period touching [from, through] that does not exist yet (parents linked).
   * Returns how many rows were created.
   */
  async generateRange(tx: Tx, tenantId: string, from: IsoDay, through: IsoDay, weekStart: number): Promise<number> {
    const rows = new Map<string, { kind: PeriodKind; start: IsoDay; end: IsoDay }>();
    for (const d of eachDay(from, through)) {
      for (const kind of KINDS) {
        const b = periodBounds(kind, d, weekStart);
        rows.set(`${kind}|${b.start}`, { kind, ...b });
      }
    }
    const list = [...rows.values()];
    // Fast path: everything exists already
    const [have] = await tx.$queryRaw<{ n: bigint }[]>`
      SELECT count(*) AS n FROM planning_periods
       WHERE tenant_id = ${tenantId}::uuid AND (kind, start_date) IN (${Prisma.join(list.map((r) => Prisma.sql`(${r.kind}, ${r.start}::date)`))})`;
    if (Number(have?.n ?? 0) === list.length) return 0;
    const values = list.map(
      (r) => Prisma.sql`(gen_random_uuid(), ${tenantId}::uuid, ${r.kind}, ${r.start}::date, ${r.end}::date)`,
    );
    const created = await tx.$executeRaw`
      INSERT INTO planning_periods (id, tenant_id, kind, start_date, end_date)
      VALUES ${Prisma.join(values)}
      ON CONFLICT (tenant_id, kind, start_date) DO NOTHING`;
    // Parents: a week belongs to the month of its first day, a day to its week. Tenant filters are explicit: the DEMO
    // seed calls this as the schema owner (no RLS) in a database with other organizations
    await tx.$executeRaw`
      UPDATE planning_periods w SET parent_id = m.id
        FROM planning_periods m
       WHERE w.tenant_id = ${tenantId}::uuid AND m.tenant_id = ${tenantId}::uuid AND w.kind = 'WEEK' AND w.parent_id IS NULL AND m.kind = 'MONTH'
         AND w.start_date BETWEEN m.start_date AND m.end_date
         AND w.start_date BETWEEN ${from}::date - 7 AND ${through}::date`;
    await tx.$executeRaw`
      UPDATE planning_periods d SET parent_id = w.id
        FROM planning_periods w
       WHERE d.tenant_id = ${tenantId}::uuid AND w.tenant_id = ${tenantId}::uuid AND d.kind = 'DAY' AND d.parent_id IS NULL AND w.kind = 'WEEK'
         AND d.start_date BETWEEN w.start_date AND w.end_date
         AND d.start_date BETWEEN ${from}::date AND ${through}::date`;
    return created;
  }

  /** Horizon generation for one organization (job + POST /admin/planning/periods/generate). */
  async generateFor(tx: Tx, tenantId: string, through?: IsoDay) {
    const s = await this.orgSetup.settingsOf(tx, tenantId);
    const today = todayIn(s.timezone);
    // the current month back to its start (monthly plans) through today + horizon (+ one week of look-ahead)
    const from = `${today.slice(0, 7)}-01`;
    const until = through ?? addDays(today, Number(s.planning.daysAhead ?? 7) + 7);
    if (until < today || until > addDays(today, 400))
      throw invalid('Invalid range', [{ path: 'through', code: 'RANGE', params: { maxDays: 400 } }]);
    const created = await this.generateRange(tx, tenantId, from, until, s.weekStart);
    return { created, from, through: until };
  }

  async generate(auth: AuthContext, input: In<typeof PeriodsGenerateRequest>) {
    return this.prisma.withTenant(auth.tenantId, (tx) => this.generateFor(tx, auth.tenantId, input.through));
  }

  /**
   * The horizon exists from the first time planning is opened: a new organization (or one that just got the module)
   * does not wait for the maintenance job. Not at onboarding: the week start is usually set after it. Safe together
   * with the job (ON CONFLICT DO NOTHING).
   */
  private async ensureStarted(tx: Tx, tenantId: string): Promise<void> {
    const { timezone } = await tx.tenant.findUniqueOrThrow({ where: { id: tenantId }, select: { timezone: true } });
    const today = await tx.planningPeriod.findFirst({
      where: { kind: 'DAY', startDate: dayToDate(todayIn(timezone)) },
      select: { id: true },
    });
    if (!today) await this.generateFor(tx, tenantId);
  }

  async list(auth: AuthContext, q: In<typeof PeriodsQuery>) {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      await this.ensureStarted(tx, auth.tenantId);
      const where: Prisma.PlanningPeriodWhereInput = {
        ...(q.kind ? { kind: q.kind } : {}),
        ...(q.status ? { status: q.status } : {}),
        ...(q.from ? { endDate: { gte: dayToDate(q.from) } } : {}),
        ...(q.to ? { startDate: { lte: dayToDate(q.to) } } : {}),
        ...(q.containing
          ? { startDate: { lte: dayToDate(q.containing) }, endDate: { gte: dayToDate(q.containing) } }
          : {}),
      };
      const [total, rows] = await Promise.all([
        tx.planningPeriod.count({ where }),
        tx.planningPeriod.findMany({
          where,
          orderBy: [{ startDate: 'asc' }, { kind: 'asc' }],
          skip: (q.page - 1) * q.pageSize,
          take: q.pageSize,
        }),
      ]);
      return { items: rows.map(periodView), total };
    });
  }
}
