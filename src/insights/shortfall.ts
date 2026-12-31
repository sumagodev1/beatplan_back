import { RequestContext } from '../common/context/request-context.js';
import { Injectable, type OnModuleInit } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import { addDays, dateToDay, type IsoDay } from '../common/dates.js';
import { logger } from '../common/logging/logger.js';
import { OutboxService } from '../common/outbox/outbox.service.js';
import { Prisma } from '../generated/prisma/client.js';
import { REPORTING_TREE } from '../hierarchy/hierarchy-sql.js';
import { InsightsFactsJob } from '../jobs/insights-jobs.js';
import type { StepTx } from '../jobs/tenant-steps.job.js';
import { masterValues } from '../planning/planning-masters.js';
import { type FigureCaller, TargetFigures } from '../planning/target-figures.js';
import { targetValuesSql } from '../planning/target-workflow.js';
import { valueAt } from '../policy/policy-engine.js';
import { PolicyService } from '../policy/policy.service.js';
import type { Tx } from '../prisma/prisma.service.js';
import { AuthzService } from '../rbac/authz.service.js';
import { EntitlementService } from '../saas/entitlement.service.js';
import { enabledModules } from '../saas/entitlements.js';
import { isTenantOperating } from '../tenancy/tenant-access.js';
import { CalendarDaysOff } from './calendar/calendar-off.js';

/** PHASE11_CONTRACT §8.5 / §8.6: organization time of the look, once a day */
export const SHORTFALL_AT = '08:00';
/** a run stops after this and the next run of the job goes on (the notices already sent are kept) */
const BUDGET_MS = 60_000;
const TARGETS_MODULE = 'targets';
const TEMPLATE = 'target.shortfall';

type Subject = { kind: 'NODE' | 'USER'; id: string };
type Period = { id: string; kind: string; startDate: Date; endDate: Date };
type Policy = { notify: boolean; points: number; fromElapsed: number };
type TypeOf = { labels: Record<string, string>; kpiKey: string | null };

/**
 * Share of a period's working days that are over (§8.6): working days before `today` ÷ working days of the period. A
 * holiday (not an optional one) or a full weekly off is no working day; a half weekly off is half of one, as the calendar
 * says. Today never counts (the look is at 08:00). null: no working day is over yet, or the period has none.
 */
export function elapsedPct(
  days: ReadonlyMap<IsoDay, readonly { kind: string; half: boolean; optional: boolean }[]>,
  from: IsoDay,
  to: IsoDay,
  today: IsoDay,
): number | null {
  let done = 0;
  let all = 0;
  for (let d = from; d <= to; d = addDays(d, 1)) {
    const offs = (days.get(d) ?? []).filter((o) => !o.optional);
    const w = offs.some((o) => o.kind === 'HOLIDAY' || !o.half) ? 0 : offs.length ? 0.5 : 1;
    all += w;
    if (d < today) done += w;
  }
  if (!done || !all) return null;
  return (done * 100) / all;
}

/** The rule of §8.6: from `fromElapsed` % of the period on, an achievement more than `points` behind the elapsed share. */
export function fallsBehind(
  achievementPct: number,
  elapsed: number,
  p: Pick<Policy, 'points' | 'fromElapsed'>,
): boolean {
  return elapsed >= p.fromElapsed && achievementPct < elapsed - p.points;
}

/**
 * Target shortfall notices (PHASE11_CONTRACT §8.6, GAPS P9-B2), step `shortfall` of `insights.facts` at 08:00 organization
 * time. For every target in force of a running week or month (a subject and a target type with a KPI): the owner (the
 * person of a share; the people placed at the node of a node target) and their manager get `target.shortfall` once per
 * target and period, when the recipient's policy (`targets.shortfall*`, organization → role → employee) says so.
 * Each recipient is asked with their own keys and scope on the day (`TargetFigures`, the same figures as the screen):
 * nobody who has left or is suspended, nobody the subject is not open to, and nobody for whom people are left out of the
 * figure (§2.8b, v2.5). The notice row and its outbox row are written in one transaction (no loss, no double).
 */
@Injectable()
export class TargetShortfall implements OnModuleInit {
  constructor(
    private readonly job: InsightsFactsJob,
    private readonly policy: PolicyService,
    private readonly outbox: OutboxService,
    private readonly daysOff: CalendarDaysOff,
    private readonly authz: AuthzService,
    private readonly entitlements: EntitlementService,
    private readonly refs: ModuleRef,
  ) {}

  onModuleInit(): void {
    this.job.addStep({
      key: 'shortfall',
      order: 40,
      modules: [TARGETS_MODULE],
      runChunked: (inTx, tenantId, day, hhmm) => this.run(inTx, tenantId, day, hhmm),
    });
  }

  private figures(): TargetFigures {
    return this.refs.get(TargetFigures, { strict: false });
  }

  /** One look per organization day from 08:00 on; a stopped look goes on with the next subject. */
  async run(inTx: StepTx, tenantId: string, today: IsoDay, hhmm: string): Promise<Record<string, number>> {
    if (hhmm < SHORTFALL_AT) return {};
    const state = await inTx(async (tx) => {
      const [s] = await tx.$queryRaw<{ day: string | null; after: string | null }[]>`
        INSERT INTO kpi_fact_state (tenant_id) VALUES (${tenantId}::uuid)
        ON CONFLICT (tenant_id) DO UPDATE SET updated_at = kpi_fact_state.updated_at
        RETURNING shortfall_day::text AS day, shortfall_after AS after`;
      return s;
    });
    if (state?.day && state.day >= today) return {};
    const started = performance.now();
    // a look of an earlier day that did not end is not continued: today's state only (no notices for past days)
    let after = state?.after?.startsWith(`${today}|`) ? state.after.slice(today.length + 1) : '';
    const count = { shortfallLooked: 0, shortfallSent: 0 };
    const work = await inTx((tx) => this.workOf(tx, today));
    const callers = new Map<string, FigureCaller | null>();
    for (const w of work) {
      const key = `${w.period.id}|${w.subject.kind}|${w.subject.id}`;
      if (key <= after) continue;
      if (performance.now() - started > BUDGET_MS) {
        await inTx((tx) => this.saveCursor(tx, tenantId, `${today}|${after}`));
        return count;
      }
      count.shortfallLooked++;
      count.shortfallSent += await this.look(inTx, tenantId, today, w, callers);
      after = key;
    }
    await inTx(
      (tx) =>
        tx.$executeRaw`UPDATE kpi_fact_state SET shortfall_day = ${today}::date, shortfall_after = NULL, updated_at = now()
                        WHERE tenant_id = ${tenantId}::uuid`,
    );
    if (count.shortfallSent) logger.info({ tenantId, today, ...count }, 'insights.facts shortfall notices');
    return count;
  }

  private saveCursor(tx: Tx, tenantId: string, cursor: string) {
    return tx.$executeRaw`UPDATE kpi_fact_state SET shortfall_after = ${cursor}, updated_at = now()
                           WHERE tenant_id = ${tenantId}::uuid`;
  }

  /** Subjects with targets in force of the weeks and months running today (a working day of them over), in a fixed order. */
  private async workOf(tx: Tx, today: IsoDay) {
    const periods = await tx.$queryRaw<Period[]>`
      SELECT id::text, kind, start_date AS "startDate", end_date AS "endDate" FROM planning_periods
       WHERE kind IN ('WEEK', 'MONTH') AND start_date < ${today}::date AND end_date >= ${today}::date
       ORDER BY id`;
    const types = await masterValues(tx, 'target_type');
    const typeOf = (code: string): TypeOf | null => {
      const v = types.get(code);
      const kpiKey = v && typeof v.metadata.kpiKey === 'string' ? v.metadata.kpiKey : null;
      return v && kpiKey ? { labels: v.labels, kpiKey } : null;
    };
    const out: {
      period: Period;
      subject: Subject;
      targets: { code: string; type: TypeOf }[];
    }[] = [];
    for (const p of periods) {
      const which = Prisma.sql`t.period_id = ${p.id}::uuid`;
      const rows = await tx.$queryRaw<{ kind: 'NODE' | 'USER'; id: string; type_code: string }[]>`
        SELECT 'NODE' AS kind, id::text, type_code FROM (${targetValuesSql('NODE', null, which)}) a WHERE v IS NOT NULL
        UNION ALL
        SELECT 'USER', id::text, type_code FROM (${targetValuesSql('USER', null, which)}) b WHERE v IS NOT NULL
        ORDER BY 1, 2, 3`;
      const by = new Map<string, (typeof out)[number]>();
      for (const r of rows) {
        const type = typeOf(r.type_code);
        if (!type) continue;
        const k = `${r.kind}|${r.id}`;
        const e = by.get(k) ?? { period: p, subject: { kind: r.kind, id: r.id }, targets: [] };
        e.targets.push({ code: r.type_code, type });
        by.set(k, e);
      }
      out.push(...by.values());
    }
    return out.sort((a, b) =>
      `${a.period.id}|${a.subject.kind}|${a.subject.id}`.localeCompare(
        `${b.period.id}|${b.subject.kind}|${b.subject.id}`,
      ),
    );
  }

  /** One subject of one period: who may be told, the elapsed share, each recipient's own figure. Returns the notices sent. */
  private async look(
    inTx: StepTx,
    tenantId: string,
    today: IsoDay,
    w: { period: Period; subject: Subject; targets: { code: string; type: TypeOf }[] },
    callers: Map<string, FigureCaller | null>,
  ): Promise<number> {
    const { period, subject } = w;
    const from = dateToDay(period.startDate);
    const to = dateToDay(period.endDate);
    const prep = await inTx(async (tx) => {
      const days =
        subject.kind === 'USER'
          ? await this.daysOff.person(tx, subject.id, from, to, 'en')
          : (await this.daysOff.node(tx, { id: subject.id, treeKey: REPORTING_TREE }, from, to, 'en')).days;
      const elapsed = elapsedPct(days, from, to, today);
      if (elapsed === null) return null;
      const recipients = await this.recipientsOf(tx, subject, today);
      if (!recipients.length) return null;
      const sent = await tx.targetShortfallNotice.findMany({
        where: { periodId: period.id, subjectKind: subject.kind, subjectId: subject.id },
        select: { typeCode: true, recipientUserId: true },
      });
      const done = new Set(sent.map((s) => `${s.typeCode}|${s.recipientUserId}`));
      const policies = await this.policy.effectiveForMany(
        tx,
        tenantId,
        recipients.map((r) => r.id),
      );
      const people = recipients
        .map((r) => ({ ...r, p: policyOf(policies.get(r.id)?.effective) }))
        .filter((r) => r.p.notify && elapsed >= r.p.fromElapsed)
        .filter((r) => w.targets.some((t) => !done.has(`${t.code}|${r.id}`)));
      return { elapsed, people, done };
    });
    if (!prep?.people.length) return 0;
    let n = 0;
    for (const r of prep.people) {
      const caller = await this.callerOf(inTx, tenantId, r.id, callers);
      if (!caller) continue;
      // as a request of theirs: the scope of the figures is read from the request's context
      const answer = await asCaller(caller, () =>
        this.figures().read({
          ...caller,
          subject,
          periodId: period.id,
          types: w.targets.map((t) => ({ code: t.code, kpiKey: t.type.kpiKey })),
          kpis: false,
        }),
      );
      // the subject is not open to this person by the rule of the figures (scope on the day, keys, module)
      if (!answer) continue;
      for (const t of w.targets) {
        if (prep.done.has(`${t.code}|${r.id}`)) continue;
        const f = answer.items.get(t.code);
        // a figure the person sees cut (people left out, a depth) or not at all is no reason to tell them
        if (!f || f.reason || f.hiddenPeople || f.achievementPct === null || f.actual === null || f.target === null)
          continue;
        if (!fallsBehind(f.achievementPct, prep.elapsed, r.p)) continue;
        const metric = t.type.labels[r.language] ?? t.type.labels.en ?? t.code;
        const wrote = await inTx(async (tx) => {
          const [row] = await tx.$queryRaw<{ id: string }[]>`
            INSERT INTO target_shortfall_notices
                   (tenant_id, period_id, subject_kind, subject_id, type_code, recipient_user_id, day)
            VALUES (${tenantId}::uuid, ${period.id}::uuid, ${subject.kind}, ${subject.id}::uuid, ${t.code},
                    ${r.id}::uuid, ${today}::date)
            ON CONFLICT (tenant_id, period_id, subject_kind, subject_id, type_code, recipient_user_id) DO NOTHING
            RETURNING id::text`;
          if (!row) return false;
          await this.outbox.enqueue(tx, {
            tenantId,
            aggregateType: 'target_shortfall',
            aggregateId: row.id,
            eventType: 'notification.requested',
            payload: {
              templateKey: TEMPLATE,
              recipients: [r.id],
              data: { metric, achieved: f.actual, target: f.target },
              link: {
                route: 'targets',
                params: { periodId: period.id, subjectKind: subject.kind, subjectId: subject.id },
              },
            },
          });
          return true;
        });
        if (wrote) n++;
      }
    }
    return n;
  }

  /**
   * The owner (the person of a share; the active people placed at the node of a node target on the day) and the
   * manager of each owner. Only active people; whether the subject is open to each is decided by their figures.
   */
  private async recipientsOf(tx: Tx, s: Subject, today: IsoDay): Promise<{ id: string; language: string }[]> {
    const owners =
      s.kind === 'USER'
        ? Prisma.sql`SELECT ${s.id}::uuid AS id`
        : Prisma.sql`SELECT a.user_id AS id FROM node_user_assignments a
                      WHERE a.tree_key = ${REPORTING_TREE} AND a.node_id = ${s.id}::uuid AND a.is_primary
                        AND a.effective_from <= ${today}::date
                        AND (a.effective_to IS NULL OR a.effective_to >= ${today}::date)`;
    return tx.$queryRaw<{ id: string; language: string }[]>`
      WITH o AS (SELECT u.id, u.reports_to_user_id FROM users u WHERE u.id IN (${owners}) AND u.status = 'ACTIVE'),
           who AS (SELECT id FROM o UNION SELECT reports_to_user_id FROM o WHERE reports_to_user_id IS NOT NULL)
      SELECT u.id::text, COALESCE(u.language, (SELECT s.default_language FROM org_settings s), 'en') AS language
        FROM users u JOIN who ON who.id = u.id
       WHERE u.status = 'ACTIVE'
       ORDER BY u.id`;
  }

  /** Keys, scope and modules of a person as now, as for a request of theirs (no session: a job has none). */
  private async callerOf(
    inTx: StepTx,
    tenantId: string,
    userId: string,
    cache: Map<string, FigureCaller | null>,
  ): Promise<FigureCaller | null> {
    if (cache.has(userId)) return cache.get(userId)!;
    const caller = await inTx(async (tx) => {
      const tenant = await tx.tenant.findUnique({ where: { id: tenantId } });
      if (!tenant || !isTenantOperating(tenant.status)) return null;
      const plan = await this.entitlements.snapshot(tenant);
      if (!plan.subscriptionActive) return null;
      const authz = await this.authz.resolve(tx, tenant, userId);
      return {
        auth: { tenantId, tenantCode: tenant.code, userId, sessionId: '' },
        authz,
        modules: new Set(enabledModules(plan.entitlements)),
      } satisfies FigureCaller;
    });
    cache.set(userId, caller);
    return caller;
  }
}

/** Runs `fn` with the person's request context (no session), as the export jobs do (`ExportAccess.as`). */
function asCaller<T>(c: FigureCaller, fn: () => Promise<T>): Promise<T> {
  return RequestContext.run(
    {
      ...(RequestContext.get() ?? { requestId: 'shortfall' }),
      tenantId: c.auth.tenantId,
      tenantCode: c.auth.tenantCode,
      userId: c.auth.userId,
      sessionId: undefined,
      dataScope: c.authz.dataScope,
      scopes: c.authz.scopes,
      roleKeys: c.authz.roles.map((r) => r.key),
    },
    fn,
  );
}

function policyOf(effective: unknown): Policy {
  const n = (path: string, d: number) => {
    const v = valueAt(effective, path);
    return typeof v === 'number' && Number.isFinite(v) ? v : d;
  };
  return {
    notify: valueAt(effective, 'targets.shortfallNotify') !== false,
    points: n('targets.shortfallPoints', 20),
    fromElapsed: n('targets.shortfallFromElapsedPct', 50),
  };
}
