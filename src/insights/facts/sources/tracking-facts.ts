import { Injectable } from '@nestjs/common';
import type { IsoDay } from '../../../common/dates.js';
import type { Tx } from '../../../prisma/prisma.service.js';
import { type ComplianceRule, complianceMany, complianceRuleOf } from '../../../tracking/compliance.js';
import { TrackingAdminService } from '../../../tracking/tracking-admin.service.js';
import { type RetentionCuts, retentionCuts, type TrackPolicy } from '../../../tracking/tracking-policy.js';
import { TrackingService } from '../../../tracking/tracking.service.js';
import type { FactContext } from '../facts-sql.js';

type Pair = { user_id: string; date: string };
const group = (pairs: Pair[]) => {
  const by = new Map<string, string[]>();
  for (const p of pairs) by.set(p.date, [...(by.get(p.date) ?? []), p.user_id]);
  return by;
};

/**
 * GPS figures of the daily facts (PHASE11 §2.4, §2.6 v2.3): `expected_minutes`, `tracked_minutes` with the stored
 * `tracking_rule`, today's `distance_km` from the raw positions, and late summaries made again before the fact.
 */
@Injectable()
export class TrackingFacts {
  constructor(
    private readonly admin: TrackingAdminService,
    private readonly tracking: TrackingService,
  ) {}

  /**
   * The first days whose raw positions (`rawFrom`) and daily summaries (`summaryFrom`) the retention job keeps — the
   * same function as the job's (`retentionCuts`), never a second number.
   */
  async cuts(tx: Tx, c: Pick<FactContext, 'tenantId' | 'today'>): Promise<RetentionCuts> {
    return retentionCuts(c.today, await this.admin.orgPolicy(tx, c.tenantId));
  }

  /**
   * Late positions: the past (person, day) pairs that a batch asked to summarise again (`location_summary_dirty`) get
   * their summary first; the marks this writes for the same pairs are not needed (the fact follows in this chunk).
   */
  async summarizeLate(tx: Tx, c: FactContext, userIds: string[], days: IsoDay[]): Promise<number> {
    const due = await tx.$queryRaw<Pair[]>`
      SELECT d.user_id::text, d.date::text FROM location_summary_dirty d
        JOIN unnest(${userIds}::uuid[], ${days}::date[]) AS x(user_id, date) ON x.user_id = d.user_id AND x.date = d.date
       WHERE d.date < ${c.today}::date`;
    if (!due.length) return 0;
    let n = 0;
    for (const [day, ids] of group(due)) n += await this.admin.summarizeIn(tx, c.tenantId, c.timezone, day, ids);
    await tx.$executeRaw`
      DELETE FROM kpi_dirty_marks m USING unnest(${due.map((d) => d.user_id)}::uuid[], ${due.map((d) => d.date)}::date[])
             AS x(user_id, date)
       WHERE m.reason = 'location_daily_summaries' AND m.user_id = x.user_id AND m.date = x.date`;
    return n;
  }

  /**
   * Minutes of every pair up to today whose raw positions are kept; the rule stored with a past day is used again
   * (a later policy change does not alter it); a day older than the raw positions keeps its stored values. So does a
   * past day that has lost raw positions to retention although it is inside the current raw cut (the period was made
   * shorter, the job ran, then longer again; or part of a day): its daily summary marked final by retention
   * (`raw_deleted_at`, P11-B74), or — for a summary from before that column — fewer left of the positions it counted
   * (received up to its computed_at; late ones do not make up for them, see `summarizeIn`), or
   * none at all while stored tracked minutes exist (B3c security audit S4). Today: the distance from the raw positions
   * with the summary's filter.
   */
  async write(tx: Tx, c: FactContext, userIds: string[], days: IsoDay[], rawCut: IsoDay): Promise<void> {
    const all = await tx.$queryRaw<(Pair & { rule: ComplianceRule | null; lost: boolean })[]>`
      SELECT f.user_id::text, f.date::text, f.tracking_rule AS rule,
             f.date < ${c.today}::date AND (l.raw_deleted_at IS NOT NULL OR raw.known < COALESCE(l.samples, 0)
                                      OR (raw.n = 0 AND f.tracked_minutes > 0)) AS lost
        FROM kpi_daily_facts f
        JOIN unnest(${userIds}::uuid[], ${days}::date[]) AS x(user_id, date) ON x.user_id = f.user_id AND x.date = f.date
        LEFT JOIN location_daily_summaries l ON l.tenant_id = f.tenant_id AND l.user_id = f.user_id AND l.date = f.date
        -- the positions of the day's window in the organization's zone now, as the summary reads them (tracksOf;
        -- recorded_on is the day in the zone of the upload: after a change of the zone it differs, B3c security L1)
        CROSS JOIN LATERAL (SELECT count(*)::int AS n,
                                   count(*) FILTER (WHERE s.received_at <= l.computed_at)::int AS known
                             FROM location_samples s
                             WHERE s.tenant_id = f.tenant_id AND s.user_id = f.user_id
                               AND s.recorded_on BETWEEN f.date - 1 AND f.date + 1
                               AND s.recorded_at >= (f.date::timestamp AT TIME ZONE ${c.timezone})
                               AND s.recorded_at < ((f.date + 1)::timestamp AT TIME ZONE ${c.timezone})) raw
       WHERE f.tenant_id = ${c.tenantId}::uuid AND f.edition = 'LIVE'
         AND f.date <= ${c.today}::date AND f.date >= ${rawCut}::date`;
    const rows = all.filter((r) => !r.lost);
    if (!rows.length) return;
    const need = [...new Set(rows.filter((r) => !r.rule || r.date === c.today).map((r) => r.user_id))];
    const policies: Map<string, TrackPolicy> = need.length
      ? await this.tracking.policiesOf(tx, c.tenantId, need)
      : new Map<string, TrackPolicy>();
    const inputs = rows.map((r) => ({
      userId: r.user_id,
      day: r.date,
      rule: r.rule && r.date < c.today ? r.rule : complianceRuleOf(policies.get(r.user_id)!),
    }));
    const m = await complianceMany(tx, c.timezone, c.today, c.now, inputs);
    const todayIds = rows.filter((r) => r.date === c.today).map((r) => r.user_id);
    const km: Map<string, { f: { distanceKm: number } }> = todayIds.length
      ? await this.admin.tracksOf(tx, c.tenantId, c.timezone, c.today, todayIds)
      : new Map<string, { f: { distanceKm: number } }>();
    const u: string[] = [];
    const d: string[] = [];
    const ex: number[] = [];
    const tr: number[] = [];
    const rule: string[] = [];
    const dist: (number | null)[] = [];
    for (const i of inputs) {
      const x = m.get(`${i.userId}|${i.day}`) ?? { expected: 0, tracked: 0 };
      u.push(i.userId);
      d.push(i.day);
      ex.push(x.expected);
      tr.push(x.tracked);
      rule.push(JSON.stringify(i.rule));
      dist.push(i.day === c.today ? Math.round((km.get(i.userId)?.f.distanceKm ?? 0) * 1000) / 1000 : null);
    }
    await tx.$executeRaw`
      UPDATE kpi_daily_facts f
         SET expected_minutes = x.ex, tracked_minutes = x.tr, tracking_rule = x.rule::jsonb,
             distance_km = COALESCE(x.km, f.distance_km)
        FROM unnest(${u}::uuid[], ${d}::date[], ${ex}::int[], ${tr}::int[], ${rule}::text[], ${dist}::numeric[])
             AS x(user_id, date, ex, tr, rule, km)
       WHERE f.tenant_id = ${c.tenantId}::uuid AND f.user_id = x.user_id AND f.date = x.date AND f.edition = 'LIVE'`;
  }
}
