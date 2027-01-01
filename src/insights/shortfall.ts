import { RequestContext } from '../common/context/request-context.js';
import { Injectable, type OnModuleInit } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import { addDays, dateToDay, type IsoDay } from '../common/dates.js';
import { logger } from '../common/logging/logger.js';
import { isDatabaseBusy, isOverTime, isSerializationFailure } from '../common/prisma-errors.js';
import { OutboxService } from '../common/outbox/outbox.service.js';
import { Prisma } from '../generated/prisma/client.js';
import { REPORTING_TREE } from '../hierarchy/hierarchy-sql.js';
import { InsightsFactsJob } from '../jobs/insights-jobs.js';
import type { StepRound, StepTx } from '../jobs/tenant-steps.job.js';
import { masterValues } from '../planning/planning-masters.js';
import { type FigureCaller, TargetFigures } from '../planning/target-figures.js';
import { targetValuesSql } from '../planning/target-workflow.js';
import { valueAt } from '../policy/policy-engine.js';
import { PolicyService } from '../policy/policy.service.js';
import type { Tx } from '../prisma/prisma.service.js';
import { AuthzService } from '../rbac/authz.service.js';
import { PERM } from '../rbac/permission-keys.js';
import { TrackingAdminService } from '../tracking/tracking-admin.service.js';
import { EntitlementService } from '../saas/entitlement.service.js';
import { enabledModules } from '../saas/entitlements.js';
import { isTenantOperating } from '../tenancy/tenant-access.js';
import { type Figure, humanizeCode } from '../notifications/notification-format.js';
import { CalendarDaysOff } from './calendar/calendar-off.js';
import { KPI_UNITS } from './kpi/catalogue.js';
import { readMeta, versionOn } from './kpi/definitions.js';
import { KpiDefinitionsService } from './kpi/kpi-definitions.service.js';
import { targetUnit, unitSourceOf } from './kpi/target-unit.js';

/** PHASE11_CONTRACT §8.5 / §8.6: organization time of the look, once a day */
export const SHORTFALL_AT = '08:00';
/**
 * One round of the job (every 5 minutes) has this much for the looks of ALL organizations together (`ownRound`, fair
 * turns); a look that runs out stops between two recipients and the next round goes on there.
 */
export const SHORTFALL = { budgetMs: 60_000 };
/** the cursor's mark of a subject whose recipients are all done */
const ALL = '~';
const TARGETS_MODULE = 'targets';
const TEMPLATE = 'target.shortfall';
/** Before a recipient is tried once more, and up to twice as long: what kept the database busy may be over */
const RETRY_AFTER_MS = 250;

type Subject = { kind: 'NODE' | 'USER'; id: string };
type Period = { id: string; kind: string; startDate: Date; endDate: Date };
type Policy = { notify: boolean; points: number; fromElapsed: number };
/** `unit`: a KPI unit the figures are certainly in, else null and the organization's own `unitText` (P11-B190/B191) */
type TypeOf = { labels: Record<string, string>; kpiKey: string | null; unit: string | null; unitText?: string };
type Cache = { callers: Map<string, FigureCaller | null>; offToday: Map<string, boolean> };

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

/** The type's labels for a notice: every language, English always there (the code in words when it has none). */
export const metricOf = (labels: Record<string, string>, code: string): Record<string, string> => ({
  ...labels,
  en: labels.en || humanizeCode(code),
});

/**
 * The rule of §8.6: from `fromElapsed` % of the period on, an achievement more than `points` behind the elapsed share.
 * Only for targets where more is better: a limit (direction DOWN) is not behind when little of it is used.
 */
export function fallsBehind(
  achievementPct: number,
  elapsed: number,
  p: Pick<Policy, 'points' | 'fromElapsed'>,
): boolean {
  return elapsed >= p.fromElapsed && achievementPct < elapsed - p.points;
}

/**
 * Target shortfall notices (PHASE11_CONTRACT §8.6, GAPS P9-B2), step `shortfall` of `insights.facts` at 08:00 organization
 * time. For every target in force of a running week or month (a subject and a target type with a KPI, not one where
 * lower is better): the owner (the person of a share; the people placed at the node of a node target) and their manager
 * get `target.shortfall` once per target and period, when the recipient's policy (`targets.shortfall*`, organization →
 * role → employee) says so.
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
    private readonly tracking: TrackingAdminService,
    private readonly definitions: KpiDefinitionsService,
    private readonly refs: ModuleRef,
  ) {}

  /** a test may narrow the budget */
  readonly limits = { ...SHORTFALL };

  onModuleInit(): void {
    this.job.addStep({
      key: 'shortfall',
      order: 40,
      modules: [TARGETS_MODULE],
      // 08:00 for every organization: a budget of its own per round, shared by all, organizations in turn
      ownRound: true,
      runChunked: (inTx, tenantId, day, hhmm, _now, round) => this.run(inTx, tenantId, day, hhmm, round),
    });
  }

  private figures(): TargetFigures {
    return this.refs.get(TargetFigures, { strict: false });
  }

  /**
   * One look per organization day from 08:00 on. The round's budget is checked before each subject (after the first of
   * the organization) and each recipient (after the first); a stopped look goes on at the next recipient or subject in
   * the next round (`shortfall_after` = day | subject # last recipient, `~`: the subject is done).
   */
  async run(
    inTx: StepTx,
    tenantId: string,
    today: IsoDay,
    hhmm: string,
    round: StepRound = { startedMs: performance.now() },
  ): Promise<Record<string, number>> {
    if (hhmm < SHORTFALL_AT) return {};
    const state = await inTx(async (tx) => {
      const [s] = await tx.$queryRaw<{ day: string | null; after: string | null }[]>`
        INSERT INTO kpi_fact_state (tenant_id) VALUES (${tenantId}::uuid)
        ON CONFLICT (tenant_id) DO UPDATE SET updated_at = kpi_fact_state.updated_at
        RETURNING shortfall_day::text AS day, shortfall_after AS after`;
      return s;
    });
    if (state?.day && state.day >= today) return {};
    const spent = () => performance.now() - round.startedMs > this.limits.budgetMs;
    // an organization after the budget is spent waits for the next round, which begins with it
    if (round.worked && spent()) {
      if (!round.stoppedAt) Object.assign(round, { stoppedAt: tenantId, stoppedWorked: false });
      return {};
    }
    round.worked = true;
    // a look of an earlier day that did not end is not continued: today's state only (no notices for past days)
    const cursor = state?.after?.startsWith(`${today}|`) ? state.after.slice(today.length + 1) : '';
    const [atSubject = '', atRecipient = ''] = cursor.split('#');
    const count = { shortfallLooked: 0, shortfallSent: 0, shortfallFailed: 0 };
    const work = await inTx((tx) => this.workOf(tx, today));
    const cache: Cache = { callers: new Map(), offToday: new Map() };
    // the first recipient of this organization in this round always may (so every round moves on)
    let first = true;
    const stop = () => {
      if (first) {
        first = false;
        return false;
      }
      return spent();
    };
    for (const w of work) {
      const key = `${w.period.id}|${w.subject.kind}|${w.subject.id}`;
      if (key < atSubject) continue;
      const after = key === atSubject ? atRecipient : '';
      if (after === ALL) continue;
      // between two subjects too, after the first one of this organization in this round (the cursor is at the last one)
      if (count.shortfallLooked && spent()) {
        if (!round.stoppedAt) Object.assign(round, { stoppedAt: tenantId, stoppedWorked: true });
        return count;
      }
      count.shortfallLooked++;
      const r = await this.look(inTx, tenantId, today, w, cache, after, stop);
      count.shortfallSent += r.sent;
      count.shortfallFailed += r.failed;
      if (r.stoppedAfter !== null) {
        await inTx((tx) => this.saveCursor(tx, tenantId, `${today}|${key}#${r.stoppedAfter}`));
        if (!round.stoppedAt) Object.assign(round, { stoppedAt: tenantId, stoppedWorked: true });
        return count;
      }
      await inTx((tx) => this.saveCursor(tx, tenantId, `${today}|${key}#${ALL}`));
    }
    await inTx(
      (tx) =>
        tx.$executeRaw`UPDATE kpi_fact_state SET shortfall_day = ${today}::date, shortfall_after = NULL, updated_at = now()
                        WHERE tenant_id = ${tenantId}::uuid`,
    );
    if (count.shortfallSent || count.shortfallFailed)
      logger.info({ tenantId, today, ...count }, 'insights.facts shortfall notices');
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
    const keyOf = (code: string) => {
      const k = types.get(code)?.metadata.kpiKey;
      return typeof k === 'string' ? k : null;
    };
    const kpis = new Map((await this.definitions.load(tx)).map((k) => [k.code, k]));
    const typeOf = (code: string): TypeOf | null => {
      const v = types.get(code);
      const kpiKey = keyOf(code);
      if (!v || !kpiKey) return null;
      // lower is better: the target is a limit. Below it nothing is missing, and for going over it the notice has no
      // words (its title says "shortfall"), so these types have none (GAPS, P11-B214)
      const kpi = kpis.get(kpiKey);
      if (kpi && (versionOn(kpi.versions, today) ?? readMeta(kpi.definition)).direction === 'DOWN') return null;
      const unit = targetUnit(v.metadata.unit, unitSourceOf(kpi), '').trim();
      const known = KPI_UNITS.find((u) => u === unit.toUpperCase()) ?? null;
      return { labels: v.labels, kpiKey, unit: known, ...(known || !unit ? {} : { unitText: unit }) };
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
    // the same order as the cursor compares (code units, not the locale)
    const k = (x: (typeof out)[number]) => `${x.period.id}|${x.subject.kind}|${x.subject.id}`;
    return out.sort((a, b) => (k(a) < k(b) ? -1 : k(a) > k(b) ? 1 : 0));
  }

  /**
   * One subject of one period: who may be told, the elapsed share, each recipient's own figure, recipients in id order
   * after `after`. `stoppedAfter`: the budget ran out after this recipient (null: the subject is done).
   */
  private async look(
    inTx: StepTx,
    tenantId: string,
    today: IsoDay,
    w: { period: Period; subject: Subject; targets: { code: string; type: TypeOf }[] },
    cache: Cache,
    after: string,
    stop: () => boolean,
  ): Promise<{ sent: number; failed: number; stoppedAfter: string | null }> {
    const { period, subject } = w;
    const from = dateToDay(period.startDate);
    const to = dateToDay(period.endDate);
    const out = { sent: 0, failed: 0, stoppedAfter: null as string | null };
    const prep = await inTx(async (tx) => {
      const days =
        subject.kind === 'USER'
          ? await this.daysOff.person(tx, subject.id, from, to, 'en')
          : (await this.daysOff.node(tx, { id: subject.id, treeKey: REPORTING_TREE }, from, to, 'en')).days;
      const elapsed = elapsedPct(days, from, to, today);
      if (elapsed === null) return null;
      const recipients = (await this.recipientsOf(tx, subject, today)).filter((r) => r.id > after);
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
      const name = people.some((r) => r.id !== subject.id) ? await this.nameOf(tx, subject) : null;
      return { elapsed, people, done, name };
    });
    if (!prep?.people.length) return out;
    let last = after;
    for (const r of prep.people) {
      if (stop()) return { ...out, stoppedAfter: last };
      last = r.id;
      try {
        out.sent += await this.tell(inTx, tenantId, today, w, cache, r, prep).catch(async (err: unknown) => {
          // a busy database or a lost serialization: this recipient once more (the notice row keeps it single); a figure
          // that ran out of time would take as long again
          if (!(isDatabaseBusy(err) && !isOverTime(err)) && !isSerializationFailure(err)) throw err;
          await new Promise((done) => setTimeout(done, RETRY_AFTER_MS * (1 + Math.random())));
          return this.tell(inTx, tenantId, today, w, cache, r, prep);
        });
      } catch (err) {
        // one person's figure that fails stops nobody else's notice, nor the look (it is tried again tomorrow)
        out.failed++;
        logger.warn({ err, tenantId, userId: r.id, subject }, 'insights.facts shortfall: a recipient was left out');
      }
    }
    return out;
  }

  /** One recipient of one subject: their own figure, and the notices of the types that fall behind for them. */
  private async tell(
    inTx: StepTx,
    tenantId: string,
    today: IsoDay,
    w: { period: Period; subject: Subject; targets: { code: string; type: TypeOf }[] },
    cache: Cache,
    r: { id: string; language: string; p: Policy },
    prep: { elapsed: number; done: Set<string>; name: string | null },
  ): Promise<number> {
    const { period, subject } = w;
    const self = subject.kind === 'USER' && subject.id === r.id;
    const caller = await this.callerOf(inTx, tenantId, r.id, cache.callers);
    if (!caller) return 0;
    // somebody else's target is read with the key that shows targets (§2.8): without it, no notice and no read
    if (!self && !caller.authz.permissions.has(PERM.targetView)) return 0;
    // on the recipient's own day off nothing goes out: the next look on a working day of theirs sends it, if still behind
    if (await this.offToday(inTx, r.id, today, cache)) return 0;
    // as a request of theirs: the scope of the figures is read from the request's context; no access log yet
    const answer = await asCaller(caller, () =>
      this.figures().read({
        ...caller,
        subject,
        periodId: period.id,
        types: w.targets.map((t) => ({ code: t.code, kpiKey: t.type.kpiKey })),
        kpis: false,
        logAccess: false,
      }),
    );
    // the subject is not open to this person by the rule of the figures (scope on the day, keys, module)
    if (!answer) return 0;
    let n = 0;
    for (const t of w.targets) {
      if (prep.done.has(`${t.code}|${r.id}`)) continue;
      const f = answer.items.get(t.code);
      // a figure the person sees cut (people left out, a depth) or not at all is no reason to tell them
      if (!f || f.reason || f.hiddenPeople || f.achievementPct === null || f.actual === null || f.target === null)
        continue;
      if (!fallsBehind(f.achievementPct, prep.elapsed, r.p)) continue;
      // P11-B190: every language of the type and the figures with their unit, put into words per recipient language
      // when the notice is written (`formatVars`); the smaller figure is rounded down, the larger up, so a target that
      // is missed never reads as reached
      const metric = metricOf(t.type.labels, t.code);
      const below = f.actual < f.target;
      const figure = (n: number, rounding: Figure['rounding']): Figure => ({
        figure: n,
        unit: t.type.unit,
        ...(t.type.unitText ? { unitText: t.type.unitText } : {}),
        ...(below ? { rounding } : {}),
      });
      const achieved = figure(f.actual, 'floor');
      const target = figure(f.target, 'ceil');
      // the person or node is named to whoever is told about somebody else's target (they see it: the figure is theirs)
      const name = !self && prep.name ? { name: prep.name } : {};
      const seen = answer.located.byType.get(t.code) ?? [];
      const wrote = await inTx(async (tx) => {
        const [row] = await tx.$queryRaw<{ id: string }[]>`
          INSERT INTO target_shortfall_notices
                 (tenant_id, period_id, subject_kind, subject_id, type_code, recipient_user_id, day)
          VALUES (${tenantId}::uuid, ${period.id}::uuid, ${subject.kind}, ${subject.id}::uuid, ${t.code},
                  ${r.id}::uuid, ${today}::date)
          ON CONFLICT (tenant_id, period_id, subject_kind, subject_id, type_code, recipient_user_id) DO NOTHING
          RETURNING id::text`;
        if (!row) return false;
        // a notice that shows other people's location figures is an access of the recipient's (§2.8b), with it
        if (seen.length) {
          const { subject: named, days } = answer.located;
          await this.tracking.access(tx, caller.auth, 'DISTANCE_VIEW', named, days, seen.length, named ? [] : seen);
        }
        await this.outbox.enqueue(tx, {
          tenantId,
          aggregateType: 'target_shortfall',
          aggregateId: row.id,
          eventType: 'notification.requested',
          payload: {
            templateKey: TEMPLATE,
            recipients: [r.id],
            data: { metric, achieved, target, ...name },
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
    return n;
  }

  /** The person's name, or the node's: only read for a recipient to whom the subject's figure is open */
  private async nameOf(tx: Tx, s: Subject): Promise<string | null> {
    if (s.kind === 'USER')
      return (await tx.user.findUnique({ where: { id: s.id }, select: { name: true } }))?.name ?? null;
    return (await tx.hierarchyNode.findUnique({ where: { id: s.id }, select: { name: true } }))?.name ?? null;
  }

  /** Is today a full day off of the person's own calendar (a holiday that is not optional, a full weekly off)? */
  private async offToday(inTx: StepTx, userId: string, today: IsoDay, cache: Cache): Promise<boolean> {
    if (cache.offToday.has(userId)) return cache.offToday.get(userId)!;
    const days = await inTx((tx) => this.daysOff.person(tx, userId, today, today, 'en'));
    const off = (days.get(today) ?? []).some((o) => !o.optional && (o.kind === 'HOLIDAY' || !o.half));
    cache.offToday.set(userId, off);
    return off;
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
