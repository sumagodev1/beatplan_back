import { Injectable } from '@nestjs/common';
import type { z } from 'zod';
import { AttendanceContext, attPolicy, type AttPolicy, autoCheckoutAt } from '../attendance/attendance-context.js';
import { AuditService } from '../common/audit/audit.service.js';
import type { AuthContext } from '../common/decorators/auth-context.js';
import { addDays, dateToDay, dayToDate, todayIn, type IsoDay } from '../common/dates.js';
import { deviceClockAudit } from '../common/device-moment.js';
import { AppError, invalid } from '../common/errors/app-error.js';
import { OutboxService } from '../common/outbox/outbox.service.js';
import type {
  TrackingBatch,
  TrackingBatchResult,
  TrackingConfig,
  TrackingConsentRequest,
  TRACKING_INACTIVE_REASONS,
} from '../contracts/tracking.js';
import { Prisma } from '../generated/prisma/client.js';
import { distanceM, pointInGeometry, type AreaGeometry } from '../geo/geo.js';
import { PolicyService } from '../policy/policy.service.js';
import { lockUser } from '../people/employee-profile.js';
import { takeRouteNo } from '../maps/route-no.js';
import { PrismaService, type Tx } from '../prisma/prisma.service.js';
import { DisclosureService } from '../rbac/disclosure.service.js';
import { fieldWorkOpenedAt } from '../attendance/attendance-rules.js';
import { TrackingLive, type LivePush } from './tracking-live.js';
import {
  CHECKIN_ONLY_TRIGGERS,
  isTrackingDay,
  localParts,
  type OpenShift,
  policyHash,
  trackPolicyOf,
  type TrackPolicy,
  trackVerdict,
  uploadEveryMinutes,
  consentIssues,
} from './tracking-policy.js';

type In<T extends z.ZodType> = z.output<T>;
type Reason = (typeof TRACKING_INACTIVE_REASONS)[number];
export const TRACKING_MODULE = 'gps_tracking';
const BATCH_MAX = 500;
/** A position may lie this far ahead of the server's clock: below SKEW_IGNORE_MS the phone's time is not corrected. */
const FUTURE_MS = 2 * 60_000;
/** Phone clock differences below this are ignored (network latency). */
const SKEW_IGNORE_MS = 2 * 60_000;
/** A mock-location alert episode ends after this long without a mock sample. */
const MOCK_EPISODE_MS = 60 * 60_000;

type Candidate = {
  t: Date;
  /** the phone's own recordedAt (dedupe key, review M8) */
  raw: Date;
  lat: number;
  lng: number;
  acc: number;
  alt: number | null;
  speed: number | null;
  heading: number | null;
  battery: number | null;
  mock: boolean;
  low: boolean;
  provider: string | null;
  activity: string | null;
  trigger: string | null;
  day: IsoDay;
};
type Fence = {
  key: string;
  geofenceId: string | null;
  customerId: string | null;
  name: string;
  inside: (lat: number, lng: number) => boolean;
};

/**
 * GPS tracking for the phone (PHASE9_CONTRACT §5.1 / §5.2): config, versioned consent (disclosure text version +
 * policy hash), batch ingest with the server-side work window (M.2 #22 — samples outside are dropped and counted,
 * never written), latest position, geofence ENTER / EXIT events, mock-location alerts, live pushes.
 */
@Injectable()
export class TrackingService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly policy: PolicyService,
    private readonly att: AttendanceContext,
    private readonly disclosure: DisclosureService,
    private readonly audit: AuditService,
    private readonly outbox: OutboxService,
    private readonly live: TrackingLive,
  ) {}

  async policyOf(
    tx: Tx,
    tenantId: string,
    userId: string,
  ): Promise<{ p: TrackPolicy; effective: Record<string, unknown> }> {
    const { effective } = await this.policy.effectiveFor(tx, tenantId, userId);
    return { p: trackPolicyOf(effective), effective: effective };
  }

  /** Tracking policies of many employees (jobs; review M14). */
  async policiesOf(tx: Tx, tenantId: string, userIds: readonly string[]): Promise<Map<string, TrackPolicy>> {
    const all = await this.policy.effectiveForMany(tx, tenantId, userIds);
    const parsed = new Map<unknown, TrackPolicy>();
    const out = new Map<string, TrackPolicy>();
    for (const [id, r] of all) {
      let p = parsed.get(r);
      if (!p) parsed.set(r, (p = trackPolicyOf(r.effective)));
      out.set(id, p);
    }
    return out;
  }

  // ───────────────────────────── consent ─────────────────────────────

  async consentState(tx: Tx, userId: string, p: TrackPolicy) {
    const version = await this.disclosure.currentVersion();
    const hash = policyHash(p);
    const last = await tx.locationDisclosureAcceptance.findFirst({
      where: { userId },
      orderBy: { acceptedAt: 'desc' },
    });
    const accepted = !!last && (version === null || last.disclosureVersion === version) && last.policyHash === hash;
    return {
      required: p.mode !== 'DISABLED',
      disclosureVersion: version,
      policyHash: hash,
      accepted,
      acceptedAt: accepted && last ? last.acceptedAt.toISOString() : null,
      deviceAcceptedAt: accepted ? (last?.deviceAcceptedAt?.toISOString() ?? null) : null,
    };
  }

  async consent(
    auth: AuthContext,
    input: In<typeof TrackingConsentRequest>,
    meta: { ip: string | null; appVersion: string | null },
  ) {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      // The consent is evidence: of two requests at the same moment the second one finds the first one's record.
      await lockUser(tx, auth.userId);
      const { p, effective } = await this.policyOf(tx, auth.tenantId, auth.userId);
      const state = await this.consentState(tx, auth.userId, p);
      const issues = consentIssues(state, input);
      if (issues.length)
        throw invalid('The disclosure or the tracking policy changed. Reload and accept again.', issues);
      if (state.accepted) return state;
      await this.record(tx, auth, input.disclosureVersion, input.policyHash, {
        ...meta,
        deviceAcceptedAt: input.deviceAcceptedAt,
        toleranceMin: attPolicy(effective).clockSkewToleranceMin,
      });
      return this.consentState(tx, auth.userId, p);
    });
  }

  /** Writes one acceptance (+ the users cache columns, audited). */
  async record(
    tx: Tx,
    auth: AuthContext,
    disclosureVersion: string,
    h: string,
    meta: {
      ip: string | null;
      appVersion: string | null;
      deviceAcceptedAt: string | undefined;
      toleranceMin: number;
    },
  ) {
    const at = new Date();
    const u = await tx.user.findUniqueOrThrow({ where: { id: auth.userId } });
    const device = await this.disclosure.consentMoment(tx, {
      sent: meta.deviceAcceptedAt,
      version: disclosureVersion,
      accountSince: u.createdAt,
      toleranceMin: meta.toleranceMin,
      now: at,
    });
    await tx.locationDisclosureAcceptance.create({
      data: {
        tenantId: auth.tenantId,
        userId: auth.userId,
        disclosureVersion,
        policyHash: h,
        acceptedAt: at,
        deviceAcceptedAt: device.at,
        deviceId: auth.devicePk ?? null,
        appVersion: meta.appVersion,
        ip: meta.ip,
      },
    });
    if (!u.locationDisclosureAcceptedAt || u.locationDisclosureVersion !== disclosureVersion)
      await tx.user.update({
        where: { id: u.id },
        data: {
          locationDisclosureAcceptedAt: at,
          locationDisclosureVersion: disclosureVersion,
          version: { increment: 1 },
        },
      });
    await this.audit.record(tx, {
      tenantId: auth.tenantId,
      actorUserId: auth.userId,
      action: 'tracking.consent_accepted',
      entity: 'user',
      entityId: auth.userId,
      after: {
        disclosureVersion,
        policyHash: h,
        acceptedAt: at.toISOString(),
        deviceAcceptedAt: device.at?.toISOString() ?? null,
      },
      metadata: { sensitive: true, deviceId: auth.devicePk ?? null, ...deviceClockAudit(device) },
    });
  }

  // ───────────────────────────── config ─────────────────────────────

  /**
   * Attendance intervals of a user overlapping [from, to] (open day → until `openUntil`). With the start-field-work step
   * each interval opens at `fieldWorkOpenedAt` (review M2: past / corrected days without a start fall back to check-in).
   * `closesAt`: when the day closes by itself at the latest (`autoCheckoutAt`), whether the job has run yet or not.
   */
  private async intervals(
    tx: Tx,
    userId: string,
    from: Date,
    to: Date,
    openUntil: Date,
    a: AttPolicy,
    fieldWorkStep: boolean,
    tz: string,
    today: IsoDay,
  ): Promise<OpenShift[]> {
    const days = await tx.attendanceDay.findMany({
      where: {
        userId,
        deletedAt: null,
        checkInAt: { not: null, lte: to },
        OR: [{ checkOutAt: null }, { checkOutAt: { gte: from } }],
      },
      select: {
        date: true,
        checkInAt: true,
        checkOutAt: true,
        expectedEnd: true,
        fieldWorkStartedAt: true,
        source: true,
        flags: true,
      },
      orderBy: { date: 'desc' },
    });
    return days.flatMap((d) => {
      const opened = fieldWorkOpenedAt(d, fieldWorkStep, today);
      if (!opened || opened > to) return [];
      return [
        {
          from: opened.getTime(),
          to: (d.checkOutAt ?? openUntil).getTime(),
          day: dateToDay(d.date),
          closesAt: autoCheckoutAt(d, a, tz).at.getTime(),
          checkIn: d.checkInAt!.getTime(),
          checkInDay: localParts(d.checkInAt!, tz).day,
          expectedEnd: d.expectedEnd?.getTime() ?? null,
        },
      ];
    });
  }

  /** Is a date a tracking day of this person? Each date is asked once. */
  private trackingDays(tx: Tx, userId: string, p: TrackPolicy) {
    const known = new Map<IsoDay, Promise<boolean>>();
    return (day: IsoDay): Promise<boolean> => {
      let is = known.get(day);
      if (!is)
        known.set(
          day,
          (is = this.att
            .classify(tx, day, [userId])
            .then((c) => isTrackingDay(p.trackingDays, day, !!c.get(userId)?.nonWorking))),
        );
      return is;
    };
  }

  /**
   * With tracking hours over midnight: until which clock time of these days nothing is taken, because the hours began
   * on a day off (P11-B182). Key `${userId}|${day}`; a day that is not in the answer has no such time.
   */
  async closedMornings(
    tx: Tx,
    pairs: readonly { userId: string; day: IsoDay; p: TrackPolicy }[],
  ): Promise<Map<string, string>> {
    const out = new Map<string, string>();
    const byDay = new Map<IsoDay, { userId: string; p: TrackPolicy }[]>();
    for (const { userId, day, p } of pairs)
      if (p.mode !== 'DISABLED' && p.workWindowOnly && p.trackingStart > p.trackingEnd)
        byDay.set(day, [...(byDay.get(day) ?? []), { userId, p }]);
    for (const [day, people] of byDay) {
      const began = addDays(day, -1);
      const cls = await this.att.classify(
        tx,
        began,
        people.map((x) => x.userId),
      );
      for (const { userId, p } of people)
        if (!isTrackingDay(p.trackingDays, began, !!cls.get(userId)?.nonWorking))
          out.set(`${userId}|${day}`, p.trackingEnd);
    }
    return out;
  }

  /** Which of these people, checked in on `day` and not out yet, have their positions taken at `now` (`trackVerdict`). */
  async takenNow(
    tx: Tx,
    tz: string,
    now: Date,
    people: readonly {
      userId: string;
      p: TrackPolicy;
      row: Parameters<typeof fieldWorkOpenedAt>[0] & { checkInAt: Date };
    }[],
  ): Promise<Set<string>> {
    const at = { t: now.getTime(), ...localParts(now, tz) };
    const ids = people.map((x) => x.userId);
    const days = new Map<IsoDay, ReturnType<AttendanceContext['classify']>>();
    const classOf = (day: IsoDay) => {
      if (!days.has(day)) days.set(day, this.att.classify(tx, day, ids));
      return days.get(day)!;
    };
    const taken = new Set<string>();
    for (const { userId, p, row } of people) {
      const opened = fieldWorkOpenedAt(row, p.fieldWorkStep, at.day);
      if (!opened) continue;
      const shift: OpenShift = {
        from: opened.getTime(),
        to: Infinity,
        day: dateToDay(row.date),
        // a day of today is not limited by its closing: the job closes it
        closesAt: Infinity,
        checkIn: row.checkInAt.getTime(),
        checkInDay: localParts(row.checkInAt, tz).day,
        expectedEnd: null,
      };
      const isDay = async (d: IsoDay) => isTrackingDay(p.trackingDays, d, !!(await classOf(d)).get(userId)?.nonWorking);
      if (!(await trackVerdict(p, at, [shift], isDay)).reason) taken.add(userId);
    }
    return taken;
  }

  /** Is tracking on right now for this employee, if not, why, and the date that decided it (`trackVerdict`). */
  async activeNow(
    tx: Tx,
    tenantId: string,
    userId: string,
    { p, a }: { p: TrackPolicy; a: AttPolicy },
    consentOk: boolean,
    now: Date,
  ) {
    const tz = await this.att.tz(tx, tenantId);
    const { day, hhmm } = localParts(now, tz);
    if (p.mode === 'DISABLED')
      return { active: false, inactiveReason: 'MODE_DISABLED' as Reason | null, decidedBy: null };
    const shifts = await this.intervals(tx, userId, now, now, now, a, p.fieldWorkStep, tz, day);
    const v = await trackVerdict(p, { t: now.getTime(), day, hhmm }, shifts, this.trackingDays(tx, userId, p));
    const reason: Reason | null = consentOk ? v.reason : 'CONSENT_REQUIRED';
    const until = v.closesAt === null ? null : new Date(v.closesAt).toISOString();
    return {
      active: reason === null,
      inactiveReason: reason,
      decidedBy: { date: v.date, trackingDay: v.trackingDay, until },
    };
  }

  async configIn(tx: Tx, tenantId: string, userId: string, now = new Date()): Promise<In<typeof TrackingConfig>> {
    const { p, effective } = await this.policyOf(tx, tenantId, userId);
    const consent = await this.consentState(tx, userId, p);
    const rules = { p, a: attPolicy(effective) };
    const a = await this.activeNow(tx, tenantId, userId, rules, !consent.required || consent.accepted, now);
    return {
      mode: p.mode,
      periodicMinutes: p.periodicMinutes,
      liveSeconds: p.liveSeconds,
      accuracyThresholdM: p.accuracyThresholdM,
      trackingDays: p.trackingDays,
      trackingStart: p.trackingStart,
      trackingEnd: p.trackingEnd,
      workWindowOnly: p.workWindowOnly,
      mockLocationAction: p.mockLocationAction,
      ...a,
      consent,
      uploadEveryMinutes: uploadEveryMinutes(p),
      batchMaxSamples: BATCH_MAX,
      serverTime: now.toISOString(),
      rawRetentionDays: p.rawRetentionDays,
    };
  }

  async config(auth: AuthContext) {
    return this.prisma.withTenant(auth.tenantId, (tx) => this.configIn(tx, auth.tenantId, auth.userId));
  }

  // ───────────────────────────── ingest ─────────────────────────────

  async ingest(auth: AuthContext, batch: In<typeof TrackingBatch>): Promise<In<typeof TrackingBatchResult>> {
    const now = new Date();
    const { result, pushes } = await this.prisma.withTenant(
      auth.tenantId,
      (tx) => this.ingestIn(tx, auth, batch, now),
      {
        timeoutMs: 30_000,
      },
    );
    for (const p of pushes) this.live.publish(auth.tenantId, p);
    return result;
  }

  private async ingestIn(tx: Tx, auth: AuthContext, batch: In<typeof TrackingBatch>, now: Date) {
    const { p, effective } = await this.policyOf(tx, auth.tenantId, auth.userId);
    const consent = await this.consentState(tx, auth.userId, p);
    if (consent.required && !consent.accepted)
      throw new AppError('CONSENT_REQUIRED', 'Accept the location disclosure first', {
        disclosureVersion: consent.disclosureVersion,
        policyHash: consent.policyHash,
      });
    if (batch.routeSharingNo) await takeRouteNo(tx, auth, batch.routeSharingNo);
    const tz = await this.att.tz(tx, auth.tenantId);
    const skew = Date.parse(batch.deviceTime) - now.getTime();
    const shift = Math.abs(skew) > SKEW_IGNORE_MS ? skew : 0;
    const dropped = {
      outsideWorkWindow: 0,
      modeDisabled: 0,
      inaccurate: 0,
      mockBlocked: 0,
      duplicate: 0,
      future: 0,
      tooOld: 0,
    };
    const oldest = now.getTime() - p.rawRetentionDays * 86_400_000;
    const times = batch.samples.map((s) => Date.parse(s.recordedAt) - shift);
    const span = { from: new Date(Math.min(...times)), to: new Date(Math.max(...times)) };
    const rules = { p, a: attPolicy(effective) };
    const shifts = await this.intervals(
      tx,
      auth.userId,
      span.from,
      span.to,
      // P11-C88: a phone clock slightly ahead (below SKEW_IGNORE_MS it is not corrected) must not lose its newest
      // samples: an open day takes what FUTURE_MS lets through
      new Date(now.getTime() + FUTURE_MS),
      rules.a,
      p.fieldWorkStep,
      tz,
      localParts(now, tz).day,
    );
    const isDay = this.trackingDays(tx, auth.userId, p);
    const cands: Candidate[] = [];
    const seen = new Set<number>();
    let mockBlocked: Candidate | null = null;
    for (let k = 0; k < batch.samples.length; k++) {
      const s = batch.samples[k]!;
      const t = times[k]!;
      if (t > now.getTime() + FUTURE_MS) {
        dropped.future++;
        continue;
      }
      if (t < oldest) {
        dropped.tooOld++;
        continue;
      }
      if (p.mode === 'DISABLED' || (p.mode === 'CHECKIN_ONLY' && !CHECKIN_ONLY_TRIGGERS.has(s.trigger ?? ''))) {
        dropped.modeDisabled++;
        continue;
      }
      const at = new Date(t);
      const { day, hhmm } = localParts(at, tz);
      if ((await trackVerdict(p, { t, day, hhmm }, shifts, isDay)).reason) {
        dropped.outsideWorkWindow++;
        continue;
      }
      if (s.accuracyM > p.accuracyThresholdM * 5) {
        dropped.inaccurate++;
        continue;
      }
      const c: Candidate = {
        t: at,
        raw: new Date(Date.parse(s.recordedAt)),
        lat: s.lat,
        lng: s.lng,
        acc: s.accuracyM,
        alt: s.altitudeM ?? null,
        speed: s.speedMps ?? null,
        heading: s.headingDeg ?? null,
        battery: s.batteryPct ?? null,
        mock: !!s.isMock,
        low: s.accuracyM > p.accuracyThresholdM,
        provider: s.provider ?? null,
        activity: s.activity ?? null,
        trigger: s.trigger ?? null,
        day,
      };
      if (c.mock && p.mockLocationAction === 'BLOCK') {
        dropped.mockBlocked++;
        mockBlocked = c;
        continue;
      }
      // review M8: duplicates are recognised on the phone's raw timestamp (a resend under another batch id gets a
      // slightly different skew shift, the raw time is identical)
      if (seen.has(c.raw.getTime())) {
        dropped.duplicate++;
        continue;
      }
      seen.add(c.raw.getTime());
      cands.push(c);
    }
    cands.sort((a, b) => a.t.getTime() - b.t.getTime());
    let stored: Candidate[] = [];
    if (cands.length) {
      const rows = cands.map(
        (c) => Prisma.sql`(gen_random_uuid(), ${auth.tenantId}::uuid, ${auth.userId}::uuid, ${c.t}, ${c.day}::date,
          ${c.lat}, ${c.lng}, ${c.acc}, ${c.alt}, ${c.speed}, ${c.heading}, ${c.battery}, ${c.mock}, ${c.low},
          ${c.provider}, ${c.activity}, ${c.trigger}, ${batch.batchId}, ${auth.devicePk ?? null}::uuid, ${c.raw})`,
      );
      const ins = await tx.$queryRaw<{ recorded_at: Date }[]>`
        INSERT INTO location_samples (id, tenant_id, user_id, recorded_at, recorded_on, lat, lng, accuracy_m, altitude_m,
          speed_mps, heading_deg, battery_pct, is_mock, low_accuracy, provider, activity, trigger, batch_id, device_id,
          client_recorded_at)
        VALUES ${Prisma.join(rows)}
        ON CONFLICT DO NOTHING
        RETURNING recorded_at`;
      const ok = new Set(ins.map((r) => r.recorded_at.getTime()));
      stored = cands.filter((c) => ok.has(c.t.getTime()));
      dropped.duplicate += cands.length - stored.length;
    }
    let geofenceEvents = 0;
    const pushes: LivePush[] = [];
    if (stored.length) {
      const last = stored[stored.length - 1]!;
      const prev = await tx.locationLatest.findUnique({ where: { userId: auth.userId } });
      const state = new Set<string>(Array.isArray(prev?.geofenceState) ? (prev.geofenceState as string[]) : []);
      // review M7: the geofence state machine only advances on samples newer than the latest position (an older
      // queued batch never produces ENTER / EXIT against the current state)
      const newer = prev ? stored.filter((c) => c.t.getTime() > prev.recordedAt.getTime()) : stored;
      if (newer.length) geofenceEvents = await this.geofences(tx, auth, newer, state, effective);
      // review M9: samples of a past day mark (user, day) for the next summaries run
      const today = todayIn(tz, now);
      const past = [...new Set(stored.map((c) => c.day))].filter((d) => d < today);
      if (past.length)
        await tx.$executeRaw`
          INSERT INTO location_summary_dirty (tenant_id, user_id, date)
          SELECT ${auth.tenantId}::uuid, ${auth.userId}::uuid, d::date FROM unnest(${past}::text[]) AS d
          ON CONFLICT DO NOTHING`;
      if (!prev || prev.recordedAt.getTime() <= last.t.getTime()) {
        const data = {
          recordedAt: last.t,
          lat: last.lat,
          lng: last.lng,
          accuracyM: last.acc,
          speedMps: last.speed,
          batteryPct: last.battery,
          isMock: last.mock,
          geofenceState: [...state],
          offlineSince: null,
          updatedAt: now,
        };
        await tx.locationLatest.upsert({
          where: { userId: auth.userId },
          create: { userId: auth.userId, tenantId: auth.tenantId, ...data },
          update: data,
        });
        pushes.push({
          userId: auth.userId,
          lat: last.lat,
          lng: last.lng,
          accuracyM: last.acc,
          recordedAt: last.t.toISOString(),
          batteryPct: last.battery,
          isMock: last.mock,
          speedKmh: last.speed === null ? null : Math.round(last.speed * 3.6 * 10) / 10,
        });
      } else await tx.locationLatest.update({ where: { userId: auth.userId }, data: { geofenceState: [...state] } });
      // a sample ends OFFLINE / GPS_OFF episodes that had begun when it was recorded: one recorded before says nothing
      // about them (kept on the phone and uploaded late), and an episode never ends before its start
      await tx.trackingAlert.updateMany({
        where: {
          userId: auth.userId,
          kind: { in: ['OFFLINE', 'GPS_OFF'] },
          endedAt: null,
          startedAt: { lte: last.t },
        },
        data: { endedAt: last.t },
      });
    }
    const mock = mockBlocked ?? [...stored].reverse().find((c) => c.mock) ?? null;
    if (mock) await this.mockAlert(tx, auth, mock, p.mockLocationAction, now);
    const a = await this.activeNow(tx, auth.tenantId, auth.userId, rules, true, now);
    // Phase 10 (§7.4, D-9): batch receipt with the phone's own drop count + provider (a replayed batchId keeps the first).
    // Its span is that of the samples really STORED (B3c comparison): its trigger marks the KPI days and asks for their
    // summaries again, and a sample dropped as too old (positions past the retention) must reach neither; a batch that
    // stored nothing has no span (counted by its upload time, as rows written before Phase 10).
    const keptTimes = stored.map((c) => c.t.getTime());
    const kept = keptTimes.length
      ? { from: new Date(Math.min(...keptTimes)), to: new Date(Math.max(...keptTimes)) }
      : { from: null, to: null };
    await tx.$executeRaw`
      INSERT INTO tracking_batches (tenant_id, user_id, batch_id, device_id, received, stored, dropped_on_device, provider,
                                    first_sample_at, last_sample_at, accuracy_limit_m)
      VALUES (${auth.tenantId}::uuid, ${auth.userId}::uuid, ${batch.batchId}::uuid, ${auth.devicePk ?? null}::uuid,
              ${batch.samples.length}, ${stored.length}, ${batch.meta?.droppedOnDevice ?? null}, ${batch.meta?.provider ?? null},
              ${kept.from}, ${kept.to}, ${p.accuracyThresholdM})
      ON CONFLICT (tenant_id, batch_id) DO NOTHING`;
    return {
      result: {
        batchId: batch.batchId,
        received: batch.samples.length,
        stored: stored.length,
        dropped,
        geofenceEvents,
        ...a,
        serverTime: now.toISOString(),
      },
      pushes,
    };
  }

  private async mockAlert(tx: Tx, auth: AuthContext, c: Candidate, action: string, now: Date) {
    const open = await tx.trackingAlert.findFirst({
      where: { userId: auth.userId, kind: 'MOCK_LOCATION', endedAt: null },
      orderBy: { startedAt: 'desc' },
    });
    const details = (open?.details ?? {}) as { lastAt?: string; count?: number };
    if (open && details.lastAt && now.getTime() - Date.parse(details.lastAt) < MOCK_EPISODE_MS) {
      await tx.trackingAlert.update({
        where: { id: open.id },
        data: { details: { ...details, lastAt: c.t.toISOString(), count: (details.count ?? 1) + 1, action } },
      });
      return;
    }
    if (open)
      await tx.trackingAlert.update({
        where: { id: open.id },
        data: { endedAt: new Date(details.lastAt ?? open.startedAt) },
      });
    const me = await tx.user.findUniqueOrThrow({
      where: { id: auth.userId },
      select: { name: true, reportsToUserId: true },
    });
    const alert = await tx.trackingAlert.create({
      data: {
        tenantId: auth.tenantId,
        userId: auth.userId,
        kind: 'MOCK_LOCATION',
        startedAt: c.t,
        lat: c.lat,
        lng: c.lng,
        details: { lastAt: c.t.toISOString(), count: 1, action },
        notifiedAt: me.reportsToUserId ? now : null,
      },
    });
    if (me.reportsToUserId)
      await this.outbox.enqueue(tx, {
        tenantId: auth.tenantId,
        aggregateType: 'tracking_alert',
        aggregateId: alert.id,
        eventType: 'notification.requested',
        payload: {
          templateKey: 'tracking.mock_location',
          recipients: [me.reportsToUserId],
          data: { userName: me.name },
          link: { route: 'tracking.alerts', params: { id: alert.id, userId: auth.userId } },
        },
      });
  }

  /**
   * Geofence ENTER / EXIT (§5.2): candidates = active geofences whose bounding box touches the batch, the fences the
   * employee is inside now, and the customers planned for the employee on the batch days (radius `visit.radiusM`).
   */
  private async geofences(
    tx: Tx,
    auth: AuthContext,
    samples: Candidate[],
    state: Set<string>,
    effective: Record<string, unknown>,
  ) {
    const lat = samples.map((s) => s.lat);
    const lng = samples.map((s) => s.lng);
    const pad = 0.01;
    const box = {
      minLat: Math.min(...lat) - pad,
      maxLat: Math.max(...lat) + pad,
      minLng: Math.min(...lng) - pad,
      maxLng: Math.max(...lng) + pad,
    };
    const insideIds = [...state].filter((k) => k.startsWith('g:')).map((k) => k.slice(2));
    const fences = await tx.geofence.findMany({
      where: {
        active: true,
        deletedAt: null,
        OR: [
          {
            minLat: { lte: box.maxLat },
            maxLat: { gte: box.minLat },
            minLng: { lte: box.maxLng },
            maxLng: { gte: box.minLng },
          },
          ...(insideIds.length ? [{ id: { in: insideIds } }] : []),
        ],
      },
    });
    const list: Fence[] = fences.map((g) => ({
      key: `g:${g.id}`,
      geofenceId: g.id,
      customerId: g.customerId,
      name: g.name,
      inside:
        g.shape === 'CIRCLE' && g.centerLat !== null && g.centerLng !== null
          ? (a, b) => distanceM(g.centerLat!, g.centerLng!, a, b) <= (g.radiusM ?? 0)
          : (a, b) => !!g.geometry && pointInGeometry(a, b, g.geometry as AreaGeometry),
    }));
    const fencedCustomers = new Set(fences.map((g) => g.customerId).filter(Boolean));
    const radius = Number(((effective.visit ?? {}) as Record<string, unknown>).radiusM ?? 100) || 100;
    const days = [...new Set(samples.map((s) => s.day))];
    const insideCust = [...state].filter((k) => k.startsWith('c:')).map((k) => k.slice(2));
    const customers = await tx.$queryRaw<{ id: string; name: string; lat: number; lng: number }[]>`
      SELECT DISTINCT c.id::text, c.name, c.lat, c.lng FROM customers c
       WHERE c.lat IS NOT NULL AND c.lng IS NOT NULL AND c.deleted_at IS NULL
         AND (c.id IN (SELECT i.customer_id FROM plan_items i WHERE i.user_id = ${auth.userId}::uuid AND i.deleted_at IS NULL
                         AND i.item_type = 'VISIT' AND i.date IN (${Prisma.join(days.map((d) => Prisma.sql`${d}::date`))}))
              ${insideCust.length ? Prisma.sql`OR c.id IN (${Prisma.join(insideCust.map((i) => Prisma.sql`${i}::uuid`))})` : Prisma.empty})`;
    for (const c of customers)
      if (!fencedCustomers.has(c.id))
        list.push({
          key: `c:${c.id}`,
          geofenceId: null,
          customerId: c.id,
          name: c.name,
          inside: (a, b) => distanceM(c.lat, c.lng, a, b) <= radius,
        });
    const known = new Set(list.map((f) => f.key));
    for (const k of [...state]) if (!known.has(k)) state.delete(k); // deleted / deactivated fences
    const events: Prisma.GeofenceEventCreateManyInput[] = [];
    for (const s of samples) {
      if (s.mock || s.low) continue;
      for (const f of list) {
        const now = f.inside(s.lat, s.lng);
        const was = state.has(f.key);
        if (now === was) continue;
        if (now) state.add(f.key);
        else state.delete(f.key);
        events.push({
          tenantId: auth.tenantId,
          userId: auth.userId,
          geofenceId: f.geofenceId,
          customerId: f.customerId,
          name: f.name,
          kind: now ? 'ENTER' : 'EXIT',
          at: s.t,
          lat: s.lat,
          lng: s.lng,
        });
      }
    }
    if (events.length) await tx.geofenceEvent.createMany({ data: events });
    return events.length;
  }

  /** The day range of samples (for jobs / reads): recorded_on bounds around a local day. */
  static dayBounds(day: IsoDay): { from: Date; to: Date } {
    return { from: dayToDate(addDays(day, -1)), to: dayToDate(addDays(day, 1)) };
  }
}
