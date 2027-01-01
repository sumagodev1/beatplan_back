import { type ComplianceRule, complianceMany, complianceRuleOf, gapLimitSec } from './compliance.js';
import { Injectable, type OnModuleInit } from '@nestjs/common';
import { sumOf, visitsOfPeople } from '../insights/facts/day-visits.js';
import { visitInCategory } from '../visits/visit-states.js';
import type { z } from 'zod';
import { AttendanceContext } from '../attendance/attendance-context.js';
import { fieldWorkOpenedAt, localInstant } from '../attendance/attendance-rules.js';
import type { AuthContext } from '../common/decorators/auth-context.js';
import { lockFactPeople } from '../insights/facts/facts-locks.js';
import { addDays, dateToDay, daysBetween, dayToDate, startOfDayIn, todayIn, type IsoDay } from '../common/dates.js';
import { AppError, invalid } from '../common/errors/app-error.js';
import { paged } from '../common/http/envelope.js';
import { OutboxService } from '../common/outbox/outbox.service.js';
import { RequestContext } from '../common/context/request-context.js';
import type {
  GeofenceEventsQuery,
  LIVE_STATUSES,
  NOT_TRACKING_REASONS,
  LocationAccessAuditQuery,
  LOCATION_ACCESS_KINDS,
  TrackingAlertsQuery,
  TrackingComplianceQuery,
  TrackingDistanceQuery,
  TrackingLiveQuery,
  TrackingTimelineQuery,
} from '../contracts/tracking.js';
import { Prisma } from '../generated/prisma/client.js';
import { distanceM } from '../geo/geo.js';
import { STEP_CHUNK, type StepTx } from '../jobs/tenant-steps.job.js';
import { FieldMaintenanceJob, TrackingMaintenanceJob } from '../jobs/field-jobs.js';
import { PrismaService, type Tx } from '../prisma/prisma.service.js';
import { PERM } from '../rbac/permission-keys.js';
import { ScopeService, seesAll, type Visible } from '../rbac/scope.service.js';
import { downsample, filterTrack, type TrackPoint } from './track-filter.js';
import {
  expectedIntervalSec,
  inHours,
  localParts,
  policyHash,
  retentionCuts,
  trackPolicyOf,
  type TrackPolicy,
} from './tracking-policy.js';
import { TRACKING_MODULE, TrackingService } from './tracking.service.js';

type In<T extends z.ZodType> = z.output<T>;
type LiveStatus = (typeof LIVE_STATUSES)[number];
export type AccessKind = (typeof LOCATION_ACCESS_KINDS)[number];
/** Heartbeat `locationPermission` values meaning "the OS denies location" (case-insensitive). */
const PERMISSION_OFF = new Set(['denied', 'off', 'none', 'revoked', 'blocked', 'never', 'disabled']);
export const permissionOff = (v: string | null | undefined) => !!v && PERMISSION_OFF.has(v.toLowerCase());
const iso = (d: Date | null | undefined) => (d ? d.toISOString() : null);
const obj = (v: unknown): Record<string, unknown> =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};

type SampleRow = { t: Date; lat: number; lng: number; acc: number | null; mock: boolean; low: boolean; rx: Date };

/**
 * Since when positions can be expected of an open day: the later of the check-in, the start of field work (with that
 * step) and the start of the tracking hours. Hours over midnight, in their second half, began the evening before.
 */
export function expectedFrom(
  p: Pick<TrackPolicy, 'fieldWorkStep' | 'workWindowOnly' | 'trackingStart' | 'trackingEnd'>,
  checkInAt: Date,
  fieldWorkStartedAt: Date | null,
  now: Date,
  tz: string,
): Date {
  const { day, hhmm } = localParts(now, tz);
  const second = p.trackingStart > p.trackingEnd && hhmm < p.trackingStart;
  const hours = p.workWindowOnly ? localInstant(second ? addDays(day, -1) : day, p.trackingStart, tz).getTime() : 0;
  const started = p.fieldWorkStep && fieldWorkStartedAt ? fieldWorkStartedAt.getTime() : 0;
  return new Date(Math.max(checkInAt.getTime(), started, hours));
}

/**
 * Live status (§5.2): LIVE ≤ 2 × expected interval since the last position, STALE ≤ gps.offlineAlertMinutes, OFFLINE
 * beyond (checked in). Without a position since `from` (`expectedFrom`) the time counts from there: the position of
 * yesterday evening does not make a day that has just begun offline.
 */
export function liveStatus(
  p: TrackPolicy,
  checkedIn: boolean,
  inWindow: boolean,
  lastAt: Date | null,
  permission: string | null,
  from: Date | null,
  now: Date,
): LiveStatus {
  if (!checkedIn || !inWindow || p.mode === 'DISABLED') return 'NOT_TRACKING';
  if (permissionOff(permission)) return 'GPS_OFF';
  const secondsSince = (at: number) => (now.getTime() - at) / 1000;
  if (lastAt && secondsSince(lastAt.getTime()) <= 2 * expectedIntervalSec(p)) return 'LIVE';
  const begin = from?.getTime() ?? now.getTime();
  if (secondsSince(Math.max(lastAt?.getTime() ?? begin, begin)) <= p.offlineAlertMinutes * 60) return 'STALE';
  return 'OFFLINE';
}

/** Web ask (§11.12): the reason behind a non-live status (null while LIVE / STALE). */
export function notTrackingReason(
  p: TrackPolicy,
  status: LiveStatus,
  o: { onLeave: boolean; checkIn: Date | null; checkOut: Date | null; inWindow: boolean; consent: boolean },
): (typeof NOT_TRACKING_REASONS)[number] | null {
  if (status === 'LIVE' || status === 'STALE') return null;
  if (p.mode === 'DISABLED') return 'TRACKING_DISABLED';
  if (o.onLeave) return 'ON_LEAVE';
  if (!o.checkIn) return 'NOT_CHECKED_IN';
  if (o.checkOut) return 'CHECKED_OUT';
  if (!o.inWindow) return 'OUTSIDE_WORK_WINDOW';
  if (!o.consent) return 'NO_CONSENT';
  return status === 'GPS_OFF' ? 'GPS_OFF' : 'OFFLINE';
}

/**
 * Tracking reads for managers (§5.3, every read audited in `location_access_audit`), and the tracking jobs:
 * `field.maintenance` step `offlineAlerts` (OFFLINE / GPS_OFF episodes → manager) and `tracking.maintenance`
 * (partitions ahead, daily summaries, retention).
 */
@Injectable()
export class TrackingAdminService implements OnModuleInit {
  constructor(
    private readonly prisma: PrismaService,
    private readonly scope: ScopeService,
    private readonly att: AttendanceContext,
    private readonly tracking: TrackingService,
    private readonly outbox: OutboxService,
    private readonly field: FieldMaintenanceJob,
    private readonly maintenance: TrackingMaintenanceJob,
  ) {}

  /** Day the platform-wide partition drop last ran in this process (review L12). */
  private partitionsDroppedOn: IsoDay | null = null;

  onModuleInit(): void {
    this.field.addStep({
      key: 'offlineAlerts',
      order: 40,
      modules: [TRACKING_MODULE, 'attendance'],
      everyMinutes: 10,
      run: async (tx, tenantId, day, hhmm, now) => this.offlineAlerts(tx, tenantId, day, hhmm, now),
    });
    this.maintenance.addStep({
      key: 'partitions',
      order: 10,
      modules: [TRACKING_MODULE],
      run: async (tx, _t, day) => ({ partitions: await this.partitions(tx, day) }),
    });
    this.maintenance.addStep({
      key: 'summaries',
      order: 20,
      modules: [TRACKING_MODULE],
      runChunked: async (inTx, tenantId, day) => ({
        summaries: await this.summarizeChunks(inTx, tenantId, addDays(day, -1)),
      }),
    });
    this.maintenance.addStep({
      key: 'retention',
      order: 30,
      retention: true,
      runChunked: async (inTx, tenantId, given, _hhmm, now) => {
        // a run started by hand may name a day that has not begun for the organization: its own today counts then, or
        // positions would go a day too early (P11-B218 (6), the same rule as the retention of the KPI facts)
        const own = todayIn(await inTx((tx) => this.att.tz(tx, tenantId)), now);
        const day = given < own ? given : own;
        const r = await this.retention(inTx, tenantId, day);
        // review L12: partitions are platform-wide — dropped once a day per process, in a short transaction of their
        // own that gives up after 5 s instead of queueing every organization's ingest behind an exclusive lock
        if (this.partitionsDroppedOn !== day) {
          this.partitionsDroppedOn = day;
          try {
            const d = await inTx(async (tx) => {
              await tx.$executeRaw`SET LOCAL lock_timeout = '5s'`;
              const [x] = await tx.$queryRaw<{ dropped: number; busy: number }[]>`
                SELECT dropped, busy FROM drop_location_partitions_before(${addDays(day, -400)}::date)`;
              return x;
            });
            r.droppedPartitions = d?.dropped ?? 0;
            // B3d second look: a partition in use is left for the next night; in the summary so it is noticed
            if (d?.busy) r.locationPartitionsBusy = d.busy;
          } catch {
            this.partitionsDroppedOn = null;
          }
        }
        return r;
      },
    });
  }

  // ───────────────────────────── helpers ─────────────────────────────

  async orgPolicy(tx: Tx, tenantId: string): Promise<TrackPolicy> {
    const t = await tx.tenant.findUniqueOrThrow({ where: { id: tenantId }, select: { policyDefaults: true } });
    return trackPolicyOf(obj(t.policyDefaults));
  }

  async rawRetentionDays(tx: Tx, tenantId: string): Promise<number> {
    return (await this.orgPolicy(tx, tenantId)).rawRetentionDays;
  }

  async access(
    tx: Tx,
    auth: AuthContext,
    kind: AccessKind,
    subject: string | null,
    range: { from?: IsoDay; to?: IsoDay } = {},
    subjects = 1,
    /** The people shown by an answer about several (§2.8b); only their number is ever answered */
    people: readonly string[] = [],
  ) {
    const c = RequestContext.get();
    await tx.locationAccessAudit.create({
      data: {
        tenantId: auth.tenantId,
        actorUserId: auth.userId,
        subjectUserId: subject,
        subjectUserIds: [...people],
        kind,
        rangeFrom: range.from ? dayToDate(range.from) : null,
        rangeTo: range.to ? dayToDate(range.to) : null,
        subjects,
        ip: c?.ip ?? null,
        channel: c?.channel ?? null,
      },
    });
  }

  private async assertSubject(tx: Tx, v: Visible, userId: string) {
    if (!(await this.scope.isVisible(tx, v, userId))) throw new AppError('NOT_FOUND', 'Employee not found');
  }

  async samples(tx: Tx, userId: string, from: Date, to: Date): Promise<SampleRow[]> {
    return tx.$queryRaw<SampleRow[]>`
      SELECT recorded_at AS t, lat, lng, accuracy_m AS acc, is_mock AS mock, low_accuracy AS low, received_at AS rx
        FROM location_samples
       WHERE user_id = ${userId}::uuid AND recorded_on BETWEEN ${dateToDay(addDays2(from, -1))}::date AND ${dateToDay(addDays2(to, 1))}::date
         AND recorded_at >= ${from} AND recorded_at < ${to}
       ORDER BY recorded_at`;
  }

  /** The one accuracy limit that ingest applied to all positions of the window; null when unknown or not the same. */
  private async accuracyLimit(tx: Tx, userId: string, from: Date, to: Date): Promise<number | null> {
    const limits = await tx.$queryRaw<{ m: number | null }[]>`
      SELECT DISTINCT b.accuracy_limit_m AS m
        FROM (SELECT DISTINCT batch_id FROM location_samples
               WHERE user_id = ${userId}::uuid AND recorded_on BETWEEN ${dateToDay(addDays2(from, -1))}::date AND ${dateToDay(addDays2(to, 1))}::date
                 AND recorded_at >= ${from} AND recorded_at < ${to}) s
        LEFT JOIN tracking_batches b ON b.user_id = ${userId}::uuid AND b.batch_id::text = s.batch_id`;
    return limits.length === 1 ? limits[0]!.m : null;
  }

  private points(rows: SampleRow[]): TrackPoint[] {
    return rows.map((r) => ({
      t: r.t.getTime(),
      lat: r.lat,
      lng: r.lng,
      acc: r.acc,
      mock: r.mock,
      lowAccuracy: r.low,
    }));
  }

  // ───────────────────────────── live ─────────────────────────────

  /**
   * Phase 9 §10.1 (team live tree): tracking status, last fix and battery of some people (caller checks scope +
   * permission; the read is audited as LIVE_VIEW by the caller's request).
   */
  async statusOf(tx: Tx, tenantId: string, userIds: string[], now = new Date()) {
    const out = new Map<
      string,
      { status: LiveStatus; lastSeenAt: string | null; batteryPct: number | null; isMock: boolean }
    >();
    if (!userIds.length) return out;
    const tz = await this.att.tz(tx, tenantId);
    const today = todayIn(tz, now);
    const p = await this.orgPolicy(tx, tenantId);
    const { hhmm } = localParts(now, tz);
    const inWindow = !p.workWindowOnly || inHours(hhmm, p.trackingStart, p.trackingEnd);
    const rows = await tx.$queryRaw<
      {
        id: string;
        at: Date | null;
        battery: number | null;
        mock: boolean | null;
        check_in: Date | null;
        check_out: Date | null;
        started: Date | null;
        permission: string | null;
      }[]
    >`
      SELECT u.id::text, l.recorded_at AS at, l.battery_pct AS battery, l.is_mock AS mock,
             d.check_in_at AS check_in, d.check_out_at AS check_out, d.field_work_started_at AS started,
             (SELECT dv.location_permission FROM devices dv WHERE dv.user_id = u.id AND dv.revoked_at IS NULL
               ORDER BY dv.last_seen_at DESC NULLS LAST LIMIT 1) AS permission
        FROM users u
        LEFT JOIN location_latest l ON l.user_id = u.id
        LEFT JOIN attendance_days d ON d.user_id = u.id AND d.date = ${today}::date AND d.deleted_at IS NULL
       WHERE u.id = ANY(${userIds}::uuid[])`;
    for (const r of rows)
      out.set(r.id, {
        status: liveStatus(
          p,
          !!r.check_in && !r.check_out,
          inWindow,
          r.at,
          r.permission,
          r.check_in && expectedFrom(p, r.check_in, r.started, now, tz),
          now,
        ),
        lastSeenAt: iso(r.at),
        batteryPct: r.battery,
        isMock: !!r.mock,
      });
    return out;
  }

  async live(auth: AuthContext, q: In<typeof TrackingLiveQuery>) {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const v = this.scope.visible(auth, PERM.gpsLiveView);
      const tz = await this.att.tz(tx, auth.tenantId);
      const now = new Date();
      const today = todayIn(tz, now);
      const p = await this.orgPolicy(tx, auth.tenantId);
      const { hhmm } = localParts(now, tz);
      const inWindow = !p.workWindowOnly || inHours(hhmm, p.trackingStart, p.trackingEnd);
      const bbox = q.bbox?.split(',').map(Number) as [number, number, number, number] | undefined;
      const rows = await tx.$queryRaw<
        {
          id: string;
          name: string;
          code: string | null;
          node: string | null;
          lat: number | null;
          lng: number | null;
          acc: number | null;
          at: Date | null;
          battery: number | null;
          mock: boolean | null;
          speed: number | null;
          check_in: Date | null;
          check_out: Date | null;
          started: Date | null;
          on_break: Date | null;
          on_leave: boolean;
          consent: boolean;
          permission: string | null;
          visit_id: string | null;
          customer_id: string | null;
          customer_name: string | null;
        }[]
      >`
        SELECT u.id::text, u.full_name AS name, u.employee_code AS code,
               (SELECT hn.name FROM node_user_assignments a JOIN hierarchy_nodes hn ON hn.id = a.node_id
                 WHERE a.user_id = u.id AND a.is_primary AND a.tree_key = 'ORG_REPORTING' AND a.effective_to IS NULL LIMIT 1) AS node,
               l.lat, l.lng, l.accuracy_m AS acc, l.recorded_at AS at, l.battery_pct AS battery, l.is_mock AS mock,
               l.speed_mps AS speed, d.check_in_at AS check_in, d.check_out_at AS check_out,
               d.field_work_started_at AS started, d.on_break_since AS on_break,
               (SELECT dv.location_permission FROM devices dv WHERE dv.user_id = u.id AND dv.revoked_at IS NULL
                 ORDER BY dv.last_seen_at DESC NULLS LAST LIMIT 1) AS permission,
               cv.id::text AS visit_id, cv.customer_id::text AS customer_id, cv.customer_name,
               (d.source = 'LEAVE') IS TRUE AS on_leave,
               EXISTS (SELECT 1 FROM location_disclosure_acceptances la WHERE la.user_id = u.id) AS consent
          FROM users u
          LEFT JOIN location_latest l ON l.user_id = u.id
          LEFT JOIN attendance_days d ON d.user_id = u.id AND d.date = ${today}::date AND d.deleted_at IS NULL
          LEFT JOIN LATERAL (SELECT vv.id, vv.customer_id, c.name AS customer_name FROM visits vv
                               JOIN customers c ON c.id = vv.customer_id
                              WHERE vv.user_id = u.id AND vv.deleted_at IS NULL AND ${visitInCategory(Prisma.sql`vv`, 'IN_PROGRESS')}
                              ORDER BY vv.check_in_at DESC NULLS LAST LIMIT 1) cv ON TRUE
         WHERE u.status = 'ACTIVE' AND ${this.scope.sql(v, Prisma.sql`u.id`)}
           AND EXISTS (SELECT 1 FROM user_roles ur JOIN roles r ON r.id = ur.role_id
                        WHERE ur.user_id = u.id AND r.deleted_at IS NULL AND 'att.record.mark' = ANY(r.permission_keys))
           ${q.teamId ? Prisma.sql`AND u.id IN (${this.scope.subtree(q.teamId)})` : Prisma.empty}
           ${
             q.nodeId
               ? Prisma.sql`AND EXISTS (SELECT 1 FROM node_user_assignments na JOIN hierarchy_closure hc ON hc.descendant_id = na.node_id
                    WHERE na.user_id = u.id AND hc.ancestor_id = ${q.nodeId}::uuid AND na.effective_to IS NULL)`
               : Prisma.empty
           }
           ${bbox ? Prisma.sql`AND l.lng BETWEEN ${bbox[0]} AND ${bbox[2]} AND l.lat BETWEEN ${bbox[1]} AND ${bbox[3]}` : Prisma.empty}
         ORDER BY u.full_name, u.id
         LIMIT 5000`;
      // the visits of the day as the figures and the monitoring of visits count them (P11-C78)
      const ids = rows.map((r) => r.id);
      const visits = await visitsOfPeople(tx, ids, today, today);
      const out = rows
        .map((r) => {
          const x = visits.get(r.id) ?? sumOf([]);
          const checkedIn = !!r.check_in && !r.check_out;
          const from = r.check_in && expectedFrom(p, r.check_in, r.started, now, tz);
          const status = liveStatus(p, checkedIn, inWindow, r.at, r.permission, from, now);
          return {
            userId: r.id,
            userName: r.name,
            employeeCode: r.code,
            nodeName: r.node,
            lat: r.lat,
            lng: r.lng,
            accuracyM: r.acc,
            recordedAt: iso(r.at),
            status,
            notTrackingReason: notTrackingReason(p, status, {
              onLeave: r.on_leave,
              checkIn: r.check_in,
              checkOut: r.check_out,
              inWindow,
              consent: r.consent,
            }),
            attendanceState: !r.check_in
              ? ('NOT_CHECKED_IN' as const)
              : r.check_out
                ? ('CHECKED_OUT' as const)
                : r.on_break
                  ? ('ON_BREAK' as const)
                  : ('CHECKED_IN' as const),
            batteryPct: r.battery,
            isMock: !!r.mock,
            currentVisit:
              r.visit_id && r.customer_id
                ? { visitId: r.visit_id, customerId: r.customer_id, customerName: r.customer_name ?? '' }
                : null,
            visits: { done: x.done, planned: x.planned, plannedDone: x.plannedDone, unplannedDone: x.unplannedDone },
            speedKmh: r.speed === null ? null : Math.round(r.speed * 3.6 * 10) / 10,
          };
        })
        .filter((r) => !q.status || r.status === q.status);
      await this.access(
        tx,
        auth,
        'LIVE_VIEW',
        out.length === 1 ? out[0]!.userId : null,
        { from: today, to: today },
        out.length,
      );
      return out;
    });
  }

  // ───────────────────────────── timeline / distance ─────────────────────────────

  async timeline(auth: AuthContext, q: In<typeof TrackingTimelineQuery>) {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const v = this.scope.visible(auth, PERM.gpsTimelineView);
      await this.assertSubject(tx, v, q.userId);
      const tz = await this.att.tz(tx, auth.tenantId);
      const from = startOfDayIn(q.date, tz);
      const to = startOfDayIn(addDays(q.date, 1), tz);
      const { p } = await this.tracking.policyOf(tx, auth.tenantId, q.userId);
      const raw = await this.samples(tx, q.userId, from, to);
      const f = filterTrack(this.points(raw), p);
      const user = await tx.user.findUniqueOrThrow({ where: { id: q.userId }, select: { name: true } });
      const day = await tx.attendanceDay.findFirst({
        where: { userId: q.userId, date: dayToDate(q.date), deletedAt: null },
      });
      const visits = await tx.$queryRaw<
        {
          id: string;
          name: string | null;
          cin: Date | null;
          cout: Date | null;
          lat: number | null;
          lng: number | null;
          clat: number | null;
          clng: number | null;
          status: string;
        }[]
      >`
        SELECT v.id::text, c.name, v.check_in_at AS cin, v.check_out_at AS cout, v.check_in_lat AS lat, v.check_in_lng AS lng,
               c.lat AS clat, c.lng AS clng, v.status
          FROM visits v JOIN customers c ON c.id = v.customer_id
         WHERE v.user_id = ${q.userId}::uuid AND v.deleted_at IS NULL
           AND (v.planned_date = ${q.date}::date OR (v.check_in_at >= ${from} AND v.check_in_at < ${to}))
         ORDER BY v.check_in_at NULLS LAST`;
      const events = await tx.geofenceEvent.findMany({
        where: { userId: q.userId, at: { gte: from, lt: to } },
        orderBy: { at: 'asc' },
      });
      const alerts = await tx.trackingAlert.findMany({
        where: {
          userId: q.userId,
          kind: { in: ['OFFLINE', 'GPS_OFF'] },
          startedAt: { lt: to },
          OR: [{ endedAt: null }, { endedAt: { gte: from } }],
        },
      });
      // gaps: inside the attendance window, no sample for longer than max(3 × interval, 15 min). The rule of the day as
      // its daily fact stored it (as RPT-07 and the stored gaps): a later change of the hours, the interval or the step
      // alters no past day; the current policy only for a day without one
      const fact = await tx.kpiDailyFact.findFirst({
        where: { userId: q.userId, date: dayToDate(q.date), edition: 'LIVE' },
        select: { trackingRule: true },
      });
      const stored =
        fact?.trackingRule && typeof fact.trackingRule === 'object' && !Array.isArray(fact.trackingRule)
          ? (fact.trackingRule as Partial<ComplianceRule>)
          : null;
      const rule = stored
        ? {
            intervalSec: typeof stored.intervalSec === 'number' ? stored.intervalSec : 0,
            fieldWorkStep: stored.fieldWorkStep === true,
            notBefore: typeof stored.notBefore === 'string' ? stored.notBefore : undefined,
            // a day stored without tracking has no expected minutes (RPT-07): no gaps either
            off: stored.mode === 'DISABLED',
          }
        : null;
      const gapMs = gapLimitSec(rule ? rule.intervalSec : expectedIntervalSec(p)) * 1000;
      const gaps: { from: string; to: string; reason: 'NO_DATA' | 'OFFLINE' | 'GPS_OFF' }[] = [];
      // they begin where the expected minutes do: at the opening of field work, not before the day's first hour in
      // which positions are taken (hours over midnight that began on a day off, `closedMornings`)
      const now = new Date();
      const opened = day ? fieldWorkOpenedAt(day, rule ? rule.fieldWorkStep : p.fieldWorkStep, todayIn(tz, now)) : null;
      const notBefore = rule
        ? rule.notBefore
        : opened
          ? (await this.tracking.closedMornings(tx, [{ userId: q.userId, day: q.date, p }])).get(
              `${q.userId}|${q.date}`,
            )
          : undefined;
      const first = notBefore ? localInstant(q.date, notBefore, tz) : null;
      const begin = opened && first && first > opened ? first : opened;
      // no tracking on the day (stored rule, else the current policy): no expected minutes, no gaps
      const off = rule ? rule.off : p.mode === 'DISABLED';
      if (day && begin && !off) {
        const end = Math.min((day.checkOutAt ?? now).getTime(), to.getTime());
        const marks = [
          begin.getTime(),
          ...raw.map((r) => r.t.getTime()).filter((t) => t >= begin.getTime() && t <= end),
          end,
        ];
        for (let k = 1; k < marks.length; k++)
          if (marks[k]! - marks[k - 1]! > gapMs) {
            const a = alerts.find(
              (x) => x.startedAt.getTime() <= marks[k]! && (x.endedAt?.getTime() ?? Infinity) >= marks[k - 1]!,
            );
            gaps.push({
              from: new Date(marks[k - 1]!).toISOString(),
              to: new Date(marks[k]!).toISOString(),
              reason: (a?.kind as 'OFFLINE' | 'GPS_OFF' | undefined) ?? 'NO_DATA',
            });
          }
      }
      await this.access(tx, auth, 'TIMELINE_VIEW', q.userId, { from: q.date, to: q.date });
      return {
        userId: q.userId,
        userName: user.name,
        date: q.date,
        attendance: day
          ? {
              checkInAt: iso(day.checkInAt),
              checkOutAt: iso(day.checkOutAt),
              statusCode: day.statusCode ?? null,
              fieldWorkStartedAt: iso(day.fieldWorkStartedAt),
            }
          : null,
        points: downsample(f.kept, 2000).map((k) => ({
          t: new Date(k.t).toISOString(),
          lat: k.lat,
          lng: k.lng,
          acc: k.acc,
          mock: k.mock,
        })),
        stops: f.stops.map((s) => {
          const vv = visits.find((x) => x.cin && x.cin.getTime() >= s.from - 5 * 60_000 && x.cin.getTime() <= s.to);
          return {
            from: new Date(s.from).toISOString(),
            to: new Date(s.to).toISOString(),
            lat: s.lat,
            lng: s.lng,
            durationMin: s.durationMin,
            visitId: vv?.id ?? null,
            customerName: vv?.name ?? null,
          };
        }),
        visits: visits.map((x) => ({
          visitId: x.id,
          customerName: x.name,
          checkInAt: iso(x.cin),
          checkOutAt: iso(x.cout),
          lat: x.lat,
          lng: x.lng,
          distanceFromCustomerM:
            x.lat !== null && x.lng !== null && x.clat !== null && x.clng !== null
              ? Math.round(distanceM(x.lat, x.lng, x.clat, x.clng))
              : null,
          statusCode: x.status,
        })),
        geofenceEvents: events.map((e) => ({ kind: e.kind as 'ENTER' | 'EXIT', at: e.at.toISOString(), name: e.name })),
        distanceKm: f.distanceKm,
        rawCount: raw.length,
        filteredCount: f.kept.length,
        dropped: f.dropped,
        accuracyLimitM: await this.accuracyLimit(tx, q.userId, from, to),
        gaps,
      };
    });
  }

  /** Distance of one employee and day: the stored summary, or computed now (today / not summarised yet). */
  async distanceOf(
    tx: Tx,
    tenantId: string,
    userId: string,
    day: IsoDay,
    tz?: string,
  ): Promise<{ distanceKm: number; source: 'SUMMARY' | 'LIVE' }> {
    const s = await tx.locationDailySummary.findUnique({
      where: { tenantId_userId_date: { tenantId, userId, date: dayToDate(day) } },
    });
    if (s) return { distanceKm: Number(s.distanceKm), source: 'SUMMARY' };
    const zone = tz ?? (await this.att.tz(tx, tenantId));
    const { p } = await this.tracking.policyOf(tx, tenantId, userId);
    const raw = await this.samples(tx, userId, startOfDayIn(day, zone), startOfDayIn(addDays(day, 1), zone));
    return { distanceKm: filterTrack(this.points(raw), p).distanceKm, source: 'LIVE' };
  }

  async distance(auth: AuthContext, q: In<typeof TrackingDistanceQuery>) {
    if (q.to < q.from || daysBetween(q.from, q.to) > 61)
      throw invalid('Invalid range', [{ path: 'to', code: 'RANGE', params: { maxDays: 62 } }]);
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const v = this.scope.visible(auth, PERM.gpsTimelineView);
      await this.assertSubject(tx, v, q.userId);
      const tz = await this.att.tz(tx, auth.tenantId);
      const out = [];
      for (let d = q.from; d <= q.to; d = addDays(d, 1))
        out.push({ date: d, ...(await this.distanceOf(tx, auth.tenantId, q.userId, d, tz)) });
      await this.access(tx, auth, 'DISTANCE_VIEW', q.userId, { from: q.from, to: q.to });
      return out;
    });
  }

  // ───────────────────────────── lists ─────────────────────────────

  async geofenceEvents(auth: AuthContext, q: In<typeof GeofenceEventsQuery>) {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const v = this.scope.visible(auth, PERM.gpsTimelineView);
      const tz = await this.att.tz(tx, auth.tenantId);
      const where = Prisma.sql`WHERE ${this.scope.sql(v, Prisma.sql`e.user_id`)}
        ${q.userId ? Prisma.sql`AND e.user_id = ${q.userId}::uuid` : Prisma.empty}
        ${q.geofenceId ? Prisma.sql`AND e.geofence_id = ${q.geofenceId}::uuid` : Prisma.empty}
        ${q.customerId ? Prisma.sql`AND e.customer_id = ${q.customerId}::uuid` : Prisma.empty}
        ${q.kind ? Prisma.sql`AND e.kind = ${q.kind}` : Prisma.empty}
        ${q.from ? Prisma.sql`AND e.at >= ${startOfDayIn(q.from, tz)}` : Prisma.empty}
        ${q.to ? Prisma.sql`AND e.at < ${startOfDayIn(addDays(q.to, 1), tz)}` : Prisma.empty}`;
      const [{ n }] = (await tx.$queryRaw<{ n: bigint }[]>`SELECT count(*) AS n FROM geofence_events e ${where}`) as [
        { n: bigint },
      ];
      const rows = await tx.$queryRaw<
        {
          id: string;
          user_id: string;
          name_u: string | null;
          geofence_id: string | null;
          customer_id: string | null;
          name: string;
          kind: string;
          at: Date;
          lat: number;
          lng: number;
        }[]
      >`
        SELECT e.id::text, e.user_id::text, u.full_name AS name_u, e.geofence_id::text, e.customer_id::text, e.name, e.kind, e.at, e.lat, e.lng
          FROM geofence_events e JOIN users u ON u.id = e.user_id ${where}
         ORDER BY e.at DESC, e.id LIMIT ${q.pageSize} OFFSET ${(q.page - 1) * q.pageSize}`;
      await this.access(
        tx,
        auth,
        'TIMELINE_VIEW',
        q.userId ?? null,
        { from: q.from, to: q.to },
        new Set(rows.map((r) => r.user_id)).size,
      );
      return paged(
        rows.map((r) => ({
          id: r.id,
          userId: r.user_id,
          userName: r.name_u,
          geofenceId: r.geofence_id,
          customerId: r.customer_id,
          name: r.name,
          kind: r.kind as 'ENTER' | 'EXIT',
          at: r.at.toISOString(),
          lat: r.lat,
          lng: r.lng,
        })),
        q.page,
        q.pageSize,
        Number(n),
      );
    });
  }

  async alerts(auth: AuthContext, q: In<typeof TrackingAlertsQuery>) {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const v = this.scope.visible(auth, PERM.gpsAlertView);
      const tz = await this.att.tz(tx, auth.tenantId);
      const where = Prisma.sql`WHERE ${this.scope.sql(v, Prisma.sql`a.user_id`)}
        ${q.kind ? Prisma.sql`AND a.kind = ${q.kind}` : Prisma.empty}
        ${q.userId ? Prisma.sql`AND a.user_id = ${q.userId}::uuid` : Prisma.empty}
        ${q.open === true ? Prisma.sql`AND a.ended_at IS NULL` : q.open === false ? Prisma.sql`AND a.ended_at IS NOT NULL` : Prisma.empty}
        ${q.from ? Prisma.sql`AND a.started_at >= ${startOfDayIn(q.from, tz)}` : Prisma.empty}
        ${q.to ? Prisma.sql`AND a.started_at < ${startOfDayIn(addDays(q.to, 1), tz)}` : Prisma.empty}`;
      const [{ n }] = (await tx.$queryRaw<{ n: bigint }[]>`SELECT count(*) AS n FROM tracking_alerts a ${where}`) as [
        { n: bigint },
      ];
      const rows = await tx.$queryRaw<
        {
          id: string;
          user_id: string;
          name: string | null;
          code: string | null;
          kind: string;
          started_at: Date;
          ended_at: Date | null;
          lat: number | null;
          lng: number | null;
          details: unknown;
          notified_at: Date | null;
        }[]
      >`
        SELECT a.id::text, a.user_id::text, u.full_name AS name, u.employee_code AS code, a.kind, a.started_at, a.ended_at,
               a.lat, a.lng, a.details, a.notified_at
          FROM tracking_alerts a JOIN users u ON u.id = a.user_id ${where}
         ORDER BY a.started_at DESC, a.id LIMIT ${q.pageSize} OFFSET ${(q.page - 1) * q.pageSize}`;
      return paged(
        rows.map((r) => ({
          id: r.id,
          userId: r.user_id,
          userName: r.name,
          employeeCode: r.code,
          kind: r.kind as 'OFFLINE',
          startedAt: r.started_at.toISOString(),
          endedAt: iso(r.ended_at),
          open: !r.ended_at,
          durationMinutes: r.ended_at ? Math.round((r.ended_at.getTime() - r.started_at.getTime()) / 60_000) : null,
          lat: r.lat,
          lng: r.lng,
          details: obj(r.details),
          notifiedAt: iso(r.notified_at),
        })),
        q.page,
        q.pageSize,
        Number(n),
      );
    });
  }

  async compliance(auth: AuthContext, q: In<typeof TrackingComplianceQuery>) {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const v = this.scope.visible(auth, [PERM.gpsLiveView, PERM.gpsAlertView], 'any');
      const tz = await this.att.tz(tx, auth.tenantId);
      const now = new Date();
      const date = q.date ?? todayIn(tz, now);
      const where = Prisma.sql`WHERE u.status = 'ACTIVE' AND ${this.scope.sql(v, Prisma.sql`u.id`)}
        AND EXISTS (SELECT 1 FROM user_roles ur JOIN roles r ON r.id = ur.role_id
                     WHERE ur.user_id = u.id AND r.deleted_at IS NULL AND 'att.record.mark' = ANY(r.permission_keys))
        ${
          q.nodeId
            ? Prisma.sql`AND EXISTS (SELECT 1 FROM node_user_assignments na JOIN hierarchy_closure hc ON hc.descendant_id = na.node_id
                 WHERE na.user_id = u.id AND hc.ancestor_id = ${q.nodeId}::uuid AND na.effective_to IS NULL)`
            : Prisma.empty
        }`;
      const [{ n }] = (await tx.$queryRaw<{ n: bigint }[]>`SELECT count(*) AS n FROM users u ${where}`) as [
        { n: bigint },
      ];
      const users = await tx.$queryRaw<{ id: string; name: string; code: string | null }[]>`
        SELECT u.id::text, u.full_name AS name, u.employee_code AS code FROM users u ${where}
         ORDER BY u.full_name, u.id LIMIT ${q.pageSize} OFFSET ${(q.page - 1) * q.pageSize}`;
      const from = startOfDayIn(date, tz);
      const to = startOfDayIn(addDays(date, 1), tz);
      const items = [];
      // expected / tracked minutes: the shared set-based rule (also the daily facts, PHASE11 §2.4)
      const policies = await this.tracking.policiesOf(
        tx,
        auth.tenantId,
        users.map((u) => u.id),
      );
      const closed = await this.tracking.closedMornings(
        tx,
        users.map((u) => ({ userId: u.id, day: date, p: policies.get(u.id)! })),
      );
      const minutes = await complianceMany(
        tx,
        tz,
        todayIn(tz, now),
        now,
        users.map((u) => ({
          userId: u.id,
          day: date,
          rule: complianceRuleOf(policies.get(u.id)!, closed.get(`${u.id}|${date}`)),
        })),
      );
      for (const u of users) {
        const p = policies.get(u.id)!;
        const consent = await this.tracking.consentState(tx, u.id, p);
        const ever = consent.accepted
          ? null
          : await tx.locationDisclosureAcceptance.findFirst({
              where: { userId: u.id },
              orderBy: { acceptedAt: 'desc' },
            });
        const dev = await tx.device.findFirst({
          where: { userId: u.id, revokedAt: null },
          orderBy: { lastSeenAt: { sort: 'desc', nulls: 'last' } },
          select: { locationPermission: true, lastSeenAt: true },
        });
        const raw = await this.samples(tx, u.id, from, to);
        const { expected, tracked } = minutes.get(`${u.id}|${date}`) ?? { expected: 0, tracked: 0 };
        items.push({
          userId: u.id,
          userName: u.name,
          employeeCode: u.code,
          consent: consent.accepted ? ('ACCEPTED' as const) : ever ? ('REQUIRED' as const) : ('NEVER' as const),
          acceptedVersion: consent.accepted ? consent.disclosureVersion : (ever?.disclosureVersion ?? null),
          acceptedAt: consent.acceptedAt ?? iso(ever?.acceptedAt),
          permission: dev?.locationPermission ?? null,
          lastSeenAt: iso(dev?.lastSeenAt),
          trackedMinutes: tracked,
          expectedMinutes: expected,
          coveragePct: expected ? Math.round((tracked / expected) * 1000) / 10 : null,
          mockCount: raw.filter((r) => r.mock).length,
          ...(await this.deviceDrops(tx, u.id, from, to)),
        });
      }
      await this.access(tx, auth, 'DAY_DETAIL', null, { from: date, to: date }, users.length);
      return paged(items, q.page, q.pageSize, Number(n));
    });
  }

  /**
   * Phase 10 (D-9): what the phone itself dropped / which provider it used, from the batch receipts whose samples fall on
   * the day (a batch spanning midnight counts for both days).
   */
  private async deviceDrops(tx: Tx, userId: string, from: Date, to: Date) {
    const [r] = await tx.$queryRaw<{ dropped: number; providers: string[] | null }[]>`
      SELECT COALESCE(sum(dropped_on_device), 0)::int AS dropped,
             array_agg(DISTINCT provider ORDER BY provider) FILTER (WHERE provider IS NOT NULL) AS providers
        FROM tracking_batches
       WHERE user_id = ${userId}::uuid
         -- review M7: the day of the samples (rows written before carry no span: the upload time)
         AND COALESCE(last_sample_at, received_at) >= ${from} AND COALESCE(first_sample_at, received_at) < ${to}`;
    return { droppedOnDevice: r?.dropped ?? 0, providers: r?.providers ?? [] };
  }

  async accessAudit(auth: AuthContext, q: In<typeof LocationAccessAuditQuery>) {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const tz = await this.att.tz(tx, auth.tenantId);
      // SEC9-L2: below ORG scope of audit.log.view only rows whose actor or subject is in my scope
      const v = this.scope.visible(auth, PERM.auditView);
      const inScope = seesAll(v)
        ? null
        : (
            await tx.$queryRaw<{ id: string }[]>`
                SELECT u.id::text FROM users u WHERE ${this.scope.sql(v, Prisma.sql`u.id`)}`
          ).map((r) => r.id);
      // the filter names one person: only one in my scope, or a row of a list would tell that this person is in it
      if (q.subjectUserId) await this.assertSubject(tx, v, q.subjectUserId);
      const where: Prisma.LocationAccessAuditWhereInput = {
        AND: [
          ...(inScope
            ? [
                {
                  OR: [
                    { actorUserId: { in: inScope } },
                    { subjectUserId: { in: inScope } },
                    { subjectUserIds: { hasSome: inScope } },
                  ],
                },
              ]
            : []),
          ...(q.subjectUserId
            ? [{ OR: [{ subjectUserId: q.subjectUserId }, { subjectUserIds: { has: q.subjectUserId } }] }]
            : []),
        ],
        ...(q.actorUserId ? { actorUserId: q.actorUserId } : {}),
        ...(q.kind ? { kind: q.kind } : {}),
        ...(q.from || q.to
          ? {
              at: {
                ...(q.from ? { gte: startOfDayIn(q.from, tz) } : {}),
                ...(q.to ? { lt: startOfDayIn(addDays(q.to, 1), tz) } : {}),
              },
            }
          : {}),
      };
      const [total, rows] = await Promise.all([
        tx.locationAccessAudit.count({ where }),
        tx.locationAccessAudit.findMany({
          where,
          orderBy: [{ at: 'desc' }, { id: 'asc' }],
          skip: (q.page - 1) * q.pageSize,
          take: q.pageSize,
        }),
      ]);
      const ids = [...new Set(rows.flatMap((r) => [r.actorUserId, r.subjectUserId].filter((x): x is string => !!x)))];
      const names = new Map(
        (await tx.user.findMany({ where: { id: { in: ids } }, select: { id: true, name: true } })).map((u) => [
          u.id,
          u.name,
        ]),
      );
      return paged(
        rows.map((r) => ({
          id: r.id,
          actorUserId: r.actorUserId,
          actorName: names.get(r.actorUserId) ?? null,
          subjectUserId: r.subjectUserId,
          subjectName: r.subjectUserId ? (names.get(r.subjectUserId) ?? null) : null,
          subjects: r.subjects,
          kind: r.kind as AccessKind,
          rangeFrom: r.rangeFrom ? dateToDay(r.rangeFrom) : null,
          rangeTo: r.rangeTo ? dateToDay(r.rangeTo) : null,
          ip: r.ip,
          channel: r.channel,
          at: r.at.toISOString(),
        })),
        q.page,
        q.pageSize,
        total,
      );
    });
  }

  // ───────────────────────────── jobs ─────────────────────────────

  /**
   * `offlineAlerts` (every 10 min): checked-in employees inside their tracking window whose last sample is older than
   * `gps.offlineAlertMinutes`, counted at the earliest from `expectedFrom` → one OFFLINE episode (manager notified once); OS location permission off → GPS_OFF.
   * Only people whose positions would be taken now (`TrackingService.takenNow`): a phone that may not record is not off.
   * Episodes of employees no longer checked in are closed.
   */
  async offlineAlerts(
    tx: Tx,
    tenantId: string,
    day: IsoDay,
    _hhmm: string,
    now: Date,
  ): Promise<Record<string, number>> {
    const people = await tx.$queryRaw<
      {
        id: string;
        name: string;
        manager: string | null;
        check_in: Date;
        last_at: Date | null;
        permission: string | null;
        lat: number | null;
        lng: number | null;
        date: Date;
        started: Date | null;
        source: string;
        flags: string[];
      }[]
    >`
      SELECT u.id::text, u.full_name AS name, u.reports_to_user_id::text AS manager, d.check_in_at AS check_in,
             d.date, d.field_work_started_at AS started, d.source, d.flags,
             l.recorded_at AS last_at, l.lat, l.lng,
             (SELECT dv.location_permission FROM devices dv WHERE dv.user_id = u.id AND dv.revoked_at IS NULL
               ORDER BY dv.last_seen_at DESC NULLS LAST LIMIT 1) AS permission
        FROM attendance_days d JOIN users u ON u.id = d.user_id
        LEFT JOIN location_latest l ON l.user_id = u.id
       WHERE d.date = ${day}::date AND d.deleted_at IS NULL AND d.check_in_at IS NOT NULL AND d.check_out_at IS NULL
         AND u.status = 'ACTIVE'`;
    let offline = 0;
    let gpsOff = 0;
    const live = new Set(people.map((x) => x.id));
    // close episodes of people who checked out / are not tracked any more
    const closed = await tx.trackingAlert.updateMany({
      where: { kind: { in: ['OFFLINE', 'GPS_OFF'] }, endedAt: null, userId: { notIn: [...live] } },
      data: { endedAt: now },
    });
    // review M14: policies and open episodes are read in bulk (no per-employee queries for the common case)
    const policies = await this.tracking.policiesOf(
      tx,
      tenantId,
      people.map((x) => x.id),
    );
    const openKeys = new Set(
      (
        await tx.trackingAlert.findMany({
          where: { kind: { in: ['OFFLINE', 'GPS_OFF'] }, endedAt: null, userId: { in: [...live] } },
          select: { userId: true, kind: true },
        })
      ).map((a) => `${a.userId}|${a.kind}`),
    );
    const tz = await this.att.tz(tx, tenantId);
    const taken = await this.tracking.takenNow(
      tx,
      tz,
      now,
      people.map((x) => ({
        userId: x.id,
        p: policies.get(x.id)!,
        row: { ...x, checkInAt: x.check_in, checkOutAt: null, fieldWorkStartedAt: x.started },
      })),
    );
    for (const x of people) {
      const p = policies.get(x.id)!;
      if (p.mode === 'DISABLED' || !taken.has(x.id)) continue;
      const from = expectedFrom(p, x.check_in, x.started, now, tz);
      const kind = permissionOff(x.permission)
        ? 'GPS_OFF'
        : liveStatus(p, true, true, x.last_at, null, from, now) === 'OFFLINE'
          ? 'OFFLINE'
          : null;
      if (!kind) continue;
      if (openKeys.has(`${x.id}|${kind}`)) continue;
      const since = x.last_at && x.last_at > from ? x.last_at : from;
      const minutes = Math.round((now.getTime() - since.getTime()) / 60_000);
      const alert = await tx.trackingAlert.create({
        data: {
          tenantId,
          userId: x.id,
          kind,
          startedAt: kind === 'OFFLINE' ? since : now,
          lat: x.lat,
          lng: x.lng,
          details: kind === 'OFFLINE' ? { minutes } : { permission: x.permission },
          notifiedAt: x.manager ? now : null,
        },
      });
      if (kind === 'OFFLINE') {
        offline++;
        await tx.locationLatest.updateMany({ where: { userId: x.id }, data: { offlineSince: since } });
      } else gpsOff++;
      if (x.manager)
        await this.outbox.enqueue(tx, {
          tenantId,
          aggregateType: 'tracking_alert',
          aggregateId: alert.id,
          eventType: 'notification.requested',
          payload: {
            templateKey: kind === 'OFFLINE' ? 'tracking.offline' : 'tracking.gps_off',
            recipients: [x.manager],
            data: { userName: x.name, minutes },
            link: { route: 'tracking.alerts', params: { id: alert.id, userId: x.id } },
          },
        });
    }
    return { offline, gpsOff, closed: closed.count };
  }

  /** Monthly partitions from last month to two months ahead (platform-wide, idempotent). */
  async partitions(tx: Tx, day: IsoDay): Promise<number> {
    const [r] = await tx.$queryRaw<
      { n: number }[]
    >`SELECT ensure_location_partitions(${addDays(day, -31)}::date, 4) AS n`;
    return r?.n ?? 0;
  }

  /**
   * Daily summaries (review M9 / M14): `day` (yesterday) for every employee with samples that day, plus every
   * (employee, day) marked dirty by a late upload. Chunks of {@link STEP_CHUNK} employees, each in its own transaction;
   * policies and samples read in bulk. Re-computed when run again.
   */
  async summarizeChunks(inTx: StepTx, tenantId: string, day: IsoDay): Promise<number> {
    const work = await inTx(async (tx) => {
      const tz = await this.att.tz(tx, tenantId);
      const from = startOfDayIn(day, tz);
      const to = startOfDayIn(addDays(day, 1), tz);
      const users = await tx.$queryRaw<{ user_id: string }[]>`
        SELECT DISTINCT user_id::text FROM location_samples
         WHERE recorded_on BETWEEN ${addDays(day, -1)}::date AND ${addDays(day, 1)}::date
           AND recorded_at >= ${from} AND recorded_at < ${to}`;
      const dirty = await tx.$queryRaw<{ user_id: string; date: Date }[]>`
        SELECT user_id::text, date FROM location_summary_dirty ORDER BY date, user_id`;
      const byDay = new Map<IsoDay, Set<string>>([[day, new Set(users.map((u) => u.user_id))]]);
      for (const d of dirty) {
        const k = dateToDay(d.date);
        if (!byDay.has(k)) byDay.set(k, new Set());
        byDay.get(k)!.add(d.user_id);
      }
      return { tz, byDay };
    });
    let n = 0;
    for (const [d, set] of work.byDay) {
      const ids = [...set];
      for (let i = 0; i < ids.length; i += STEP_CHUNK)
        n += await inTx((tx) => this.summarizeIn(tx, tenantId, work.tz, d, ids.slice(i, i + STEP_CHUNK)));
      if (!ids.length) await inTx((tx) => tx.$executeRaw`DELETE FROM location_summary_dirty WHERE date = ${d}::date`);
    }
    return n;
  }

  /** One transaction: summaries of `day` (tests). */
  async summarize(tx: Tx, tenantId: string, day: IsoDay): Promise<number> {
    return this.summarizeChunks((fn) => fn(tx), tenantId, day);
  }

  /**
   * The filtered track of these employees on `day` (the same filter as the daily summary): raw samples in bulk, one
   * policy read. The facts job uses it for today's distance (PHASE11 §2.4 v2.3) and to make late summaries again.
   */
  async tracksOf(tx: Tx, tenantId: string, tz: string, day: IsoDay, ids: string[]) {
    const from = startOfDayIn(day, tz);
    const to = startOfDayIn(addDays(day, 1), tz);
    const policies = await this.tracking.policiesOf(tx, tenantId, ids);
    const rows = await tx.$queryRaw<(SampleRow & { user_id: string })[]>`
      SELECT user_id::text, recorded_at AS t, lat, lng, accuracy_m AS acc, is_mock AS mock, low_accuracy AS low,
             received_at AS rx
        FROM location_samples
       WHERE user_id = ANY(${ids}::uuid[])
         AND recorded_on BETWEEN ${addDays(day, -1)}::date AND ${addDays(day, 1)}::date
         AND recorded_at >= ${from} AND recorded_at < ${to}
       ORDER BY user_id, recorded_at`;
    const by = new Map<string, SampleRow[]>();
    for (const r of rows) by.set(r.user_id, [...(by.get(r.user_id) ?? []), r]);
    return new Map(
      ids.map((userId) => {
        const raw = by.get(userId) ?? [];
        return [userId, { raw, f: filterTrack(this.points(raw), policies.get(userId)) }] as const;
      }),
    );
  }

  /**
   * Summaries of `day` for these employees, made again in one transaction (the nightly job, the facts job for late
   * positions, retention just before positions go). Raw positions are deleted only by retention, and a stored summary
   * of a day that has lost positions is never written again, whatever asks for it (PHASE11 §2.6 "A day whose raw
   * positions are deleted"; B3c comparison):
   *  - a summary that retention marked (`raw_deleted_at`, set in the transaction of the deletion; B3d, P11-B74) is final;
   *  - a day before the organization's raw cut (gps.rawRetentionDays, today) is left alone, except by retention itself;
   *  - a summary from before that column is written again only while every position it counted (received up to its
   *    computed_at, both on the database's clock) is still there; late positions do not make up for missing ones.
   * A day without positions gets no summary row (not a row with 0 km). The queue rows of these people and the day go
   * in every case.
   */
  async summarizeIn(
    tx: Tx,
    tenantId: string,
    tz: string,
    day: IsoDay,
    all: string[],
    opts: { beforeRetention?: boolean } = {},
  ): Promise<number> {
    // B3c code review C1: the facts' locks of these people before the samples are read. Without them the night job
    // could read, a late batch commit, the facts job make the right summary and take the batch's mark, and then the
    // night job write its old figure for good. With them the facts job waits and works the mark off afterwards. The
    // facts job itself holds them already when it calls this (advisory locks of the same transaction nest).
    await lockFactPeople(tx, tenantId, all);
    // a day before the raw cut: the night job and the facts job never touch its summary (its queue rows go). Retention
    // itself summarizes the days it is about to delete, while their positions are all still there, before it deletes
    // them (it finds them without the queue: no summary, or fewer positions counted than there are)
    if (!opts.beforeRetention && day < retentionCuts(todayIn(tz), await this.orgPolicy(tx, tenantId)).rawFrom) {
      await tx.$executeRaw`DELETE FROM location_summary_dirty WHERE date = ${day}::date AND user_id = ANY(${all}::uuid[])`;
      return 0;
    }
    const tracks = await this.tracksOf(tx, tenantId, tz, day, all);
    const stored = new Map(
      (
        await tx.$queryRaw<{ user_id: string; samples: number; computed_at: Date; final: boolean }[]>`
          SELECT user_id::text, samples, computed_at, raw_deleted_at IS NOT NULL AS final FROM location_daily_summaries
           WHERE date = ${day}::date AND user_id = ANY(${all}::uuid[])`
      ).map((r) => [r.user_id, r]),
    );
    const ids = all.filter((u) => {
      const { raw } = tracks.get(u)!;
      const had = stored.get(u);
      if (!had) return raw.length > 0;
      // retention deleted positions of this day: the summary is final (P11-B74)
      if (had.final) return false;
      // whatever the summary counted had been received by then: fewer of those left = positions were deleted. Late
      // ones do not make up for them, however many come
      return raw.filter((r) => r.rx.getTime() <= had.computed_at.getTime()).length >= had.samples;
    });
    await tx.$executeRaw`DELETE FROM location_summary_dirty WHERE date = ${day}::date AND user_id = ANY(${all}::uuid[])`;
    if (!ids.length) return 0;
    const values = ids.map((userId) => {
      const { raw, f } = tracks.get(userId)!;
      return Prisma.sql`(gen_random_uuid(), ${tenantId}::uuid, ${userId}::uuid, ${day}::date, ${raw[0]?.t ?? null}::timestamptz,
        ${raw[raw.length - 1]?.t ?? null}::timestamptz, ${raw.length}::int, ${f.distanceKm}::float8,
        ${JSON.stringify(
          f.stops.map((st) => ({ ...st, from: new Date(st.from).toISOString(), to: new Date(st.to).toISOString() })),
        )}::jsonb, ${f.movingMinutes}::int, ${f.idleMinutes}::int, ${raw.filter((r) => r.mock).length}::int,
        clock_timestamp())`;
    });
    // a row that retention made final after it was read above stays as it is (trigger location_summary_final); any
    // other update of a final row is an error
    await tx.$executeRaw`SELECT set_config('app.summary_final', 'keep', true)`;
    await tx.$executeRaw`
      INSERT INTO location_daily_summaries (id, tenant_id, user_id, date, first_at, last_at, samples, distance_km, stops,
        moving_minutes, idle_minutes, mock_count, computed_at)
      VALUES ${Prisma.join(values)}
      ON CONFLICT (tenant_id, user_id, date) DO UPDATE SET
        first_at = EXCLUDED.first_at, last_at = EXCLUDED.last_at, samples = EXCLUDED.samples,
        distance_km = EXCLUDED.distance_km, stops = EXCLUDED.stops, moving_minutes = EXCLUDED.moving_minutes,
        idle_minutes = EXCLUDED.idle_minutes, mock_count = EXCLUDED.mock_count, computed_at = EXCLUDED.computed_at`;
    await tx.$executeRaw`SELECT set_config('app.summary_final', '', true)`;
    return ids.length;
  }

  /**
   * Retention (§5.3): raw samples + geofence events (+ Phase 10 batch receipts) older than gps.rawRetentionDays, summaries
   * older than N months. One transaction per day of samples: an organization that was away may have many.
   *
   * The summary of a day is promised for longer than its positions. So a day without one, or with positions that came
   * after it, is summarized before they go; afterwards a mark for such a day would only empty its summary.
   */
  async retention(inTx: StepTx, tenantId: string, day: IsoDay): Promise<Record<string, number>> {
    const { tz, cutDay, cut, sumCut, raw } = await inTx(async (tx) => {
      const p = await this.orgPolicy(tx, tenantId);
      const tz = await this.att.tz(tx, tenantId);
      // the same cuts as the KPI facts (tracking-policy retentionCuts)
      const { rawFrom: cutDay, summaryFrom } = retentionCuts(day, p);
      const cut = startOfDayIn(cutDay, tz);
      const sumCut = dayToDate(summaryFrom);
      const raw = await tx.$queryRaw<{ d: IsoDay }[]>`
        SELECT DISTINCT recorded_on::text AS d FROM location_samples
         WHERE recorded_on <= ${cutDay}::date AND recorded_at < ${cut} ORDER BY 1`;
      return { tz, cutDay, cut, sumCut, raw };
    });
    if (raw.length) {
      const open = await inTx(
        (tx) => tx.$queryRaw<{ user_id: string; d: IsoDay }[]>`
          SELECT x.user_id::text, x.d::text AS d
            FROM (SELECT user_id, (recorded_at AT TIME ZONE ${tz})::date AS d, count(*) AS n FROM location_samples
                   WHERE recorded_on <= ${cutDay}::date AND recorded_at < ${cut} GROUP BY 1, 2) x
            LEFT JOIN location_daily_summaries s ON s.user_id = x.user_id AND s.date = x.d
           WHERE x.d >= ${dateToDay(sumCut)}::date
             -- no summary, positions that came after it (more than it counted), or a queue row
             AND (s.user_id IS NULL OR x.n > s.samples
               OR EXISTS (SELECT 1 FROM location_summary_dirty m WHERE m.user_id = x.user_id AND m.date = x.d))
           ORDER BY x.d, x.user_id`,
      );
      for (const d of new Set(open.map((o) => o.d))) {
        const ids = open.filter((o) => o.d === d).map((o) => o.user_id);
        for (let i = 0; i < ids.length; i += STEP_CHUNK)
          await inTx((tx) =>
            this.summarizeIn(tx, tenantId, tz, d, ids.slice(i, i + STEP_CHUNK), { beforeRetention: true }),
          );
      }
    }
    let purgedSamples = 0;
    for (const { d } of raw)
      purgedSamples += await inTx(async (tx) => {
        // the summaries of the days that lose positions become final in the same transaction (P11-B74): whatever comes
        // later for such a day (a late upload that began before this, a longer period of a person) never rewrites them
        const [r] = await tx.$queryRaw<{ n: number }[]>`
          WITH del AS (
            DELETE FROM location_samples WHERE recorded_on = ${d}::date AND recorded_at < ${cut}
            RETURNING user_id, (recorded_at AT TIME ZONE ${tz})::date AS day),
          fin AS (
            UPDATE location_daily_summaries s SET raw_deleted_at = clock_timestamp()
              FROM (SELECT DISTINCT user_id, day FROM del) x
             WHERE s.user_id = x.user_id AND s.date = x.day AND s.raw_deleted_at IS NULL
            RETURNING 1)
          SELECT (SELECT count(*) FROM del)::int AS n, (SELECT count(*) FROM fin)::int AS f`;
        return Number(r?.n ?? 0);
      });
    return inTx(async (tx) => {
      await tx.locationSummaryDirty.deleteMany({ where: { date: { lt: dayToDate(cutDay) } } });
      const events = await tx.geofenceEvent.deleteMany({ where: { at: { lt: cut } } });
      // the last position is one of the raw positions too; of a person who has left nobody needs it
      const latest = await tx.$executeRaw`
        DELETE FROM location_latest l WHERE l.recorded_at < ${cut}
            OR EXISTS (SELECT 1 FROM users u WHERE u.id = l.user_id AND u.status = 'EXITED')`;
      // Phase 10: batch receipts follow the raw samples
      const batches = await tx.trackingBatchReceipt.deleteMany({ where: { receivedAt: { lt: cut } } });
      const summaries = await tx.locationDailySummary.deleteMany({ where: { date: { lt: sumCut } } });
      return {
        purgedSamples,
        purgedEvents: events.count,
        purgedBatches: batches.count,
        purgedLatest: latest,
        purgedSummaries: summaries.count,
      };
    });
  }

  /** For tests / the coordinator: the consent hash of an employee. */
  async hashOf(tenantId: string, userId: string): Promise<string> {
    return this.prisma.withTenant(tenantId, async (tx) =>
      policyHash((await this.tracking.policyOf(tx, tenantId, userId)).p),
    );
  }
}

function addDays2(d: Date, n: number): Date {
  return new Date(d.getTime() + n * 86_400_000);
}
