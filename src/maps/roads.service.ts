import { Injectable, type OnModuleInit } from '@nestjs/common';
import type { z } from 'zod';
import { AttendanceContext } from '../attendance/attendance-context.js';
import { AuditService } from '../common/audit/audit.service.js';
import { addDays, dateToDay, dayToDate, type IsoDay, startOfDayIn, todayIn } from '../common/dates.js';
import type { AuthContext } from '../common/decorators/auth-context.js';
import { AppError, invalid } from '../common/errors/app-error.js';
import type { RoadPathQuery, RouteSharingRequest } from '../contracts/maps.js';
import { FieldMaintenanceJob, TrackingMaintenanceJob } from '../jobs/field-jobs.js';
import type { StepTx } from '../jobs/tenant-steps.job.js';
import { logger } from '../common/logging/logger.js';
import { lockUser } from '../people/employee-profile.js';
import { PrismaService, type Tx } from '../prisma/prisma.service.js';
import { PERM } from '../rbac/permission-keys.js';
import { ScopeService } from '../rbac/scope.service.js';
import { filterTrack } from '../tracking/track-filter.js';
import { TrackingAdminService } from '../tracking/tracking-admin.service.js';
import { TRACKING_MODULE, TrackingService } from '../tracking/tracking.service.js';
import { MapSettingsService } from './map-settings.service.js';
import { RoadsAdapter, RoadsError, type RoadsErrorCode } from './roads-adapter.js';
import {
  chunksOf,
  currentAnswer,
  inputHash,
  pieces,
  type RoadSegment,
  shareable,
  stitch,
  type TP,
} from './roads-path.js';

/** The text the phone shows; a changed text asks everybody again (nothing goes out until they agree to the new one). */
export const ROUTE_SHARING_TEXT_VERSION = '2026-12-roads-v1';
/** Google service terms 18.3: 30 consecutive days at most; the purge runs once a day. */
const KEEP_DAYS = 29;
const MAX_ATTEMPTS = 5;
const RETRY_MS = 60 * 60_000;
const PER_RUN = 50;
/** A run that died leaves its day to the next one after this time. */
const CLAIM_MS = 15 * 60_000;

/**
 * Google Roads line of a day (picture only: distances, claims, KPIs and geofences keep the recorded points). A manager
 * opening a closed day queues it; the field job sends the coordinates the employee agreed to share, nothing else.
 */
@Injectable()
export class RoadsService implements OnModuleInit {
  constructor(
    private readonly prisma: PrismaService,
    private readonly settings: MapSettingsService,
    private readonly adapter: RoadsAdapter,
    private readonly tracking: TrackingService,
    private readonly admin: TrackingAdminService,
    private readonly att: AttendanceContext,
    private readonly scope: ScopeService,
    private readonly audit: AuditService,
    private readonly field: FieldMaintenanceJob,
    private readonly maintenance: TrackingMaintenanceJob,
  ) {}

  onModuleInit(): void {
    this.field.addStep({
      key: 'roadPaths',
      order: 90,
      modules: [TRACKING_MODULE],
      runChunked: (inTx, tenantId, day) => this.process(inTx, tenantId, day),
    });
    // no module condition: Google's 30 days also end for an organization that switched tracking off
    this.maintenance.addStep({
      key: 'roadPathsPurge',
      order: 40,
      run: async (tx, tenantId, day, _hhmm, now) => this.purge(tx, tenantId, day, now),
    });
  }

  // ── the employee's own answer ──
  private answers(tx: Tx, userId: string) {
    return tx.routeSharingConsent.findMany({ where: { userId }, orderBy: { receivedAt: 'asc' } });
  }

  private async stateOf(tx: Tx, auth: AuthContext) {
    const s = await this.settings.effectiveFor(tx, auth.tenantId);
    const a = currentAnswer(await this.answers(tx, auth.userId), ROUTE_SHARING_TEXT_VERSION);
    return {
      available: s.roadsEnabled,
      textVersion: ROUTE_SHARING_TEXT_VERSION,
      accepted: a?.accepted ?? null,
      at: a?.at.toISOString() ?? null,
    };
  }

  sharing(auth: AuthContext) {
    return this.prisma.withTenant(auth.tenantId, (tx) => this.stateOf(tx, auth));
  }

  async answer(auth: AuthContext, input: z.infer<typeof RouteSharingRequest>, appVersion: string | null) {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      await lockUser(tx, auth.userId);
      const state = await this.stateOf(tx, auth);
      if (input.textVersion !== state.textVersion)
        throw invalid('The text changed. Reload and answer again.', [{ path: 'textVersion', code: 'STALE_VERSION' }]);
      // a "no" is always taken, a "yes" only while there is something to agree to
      if (input.accepted && !state.available)
        throw new AppError('CONFLICT', 'Your organization does not use Google Roads', { reason: 'NOT_AVAILABLE' });
      if (state.accepted === input.accepted) return state;
      const now = new Date();
      await tx.routeSharingConsent.create({
        data: {
          tenantId: auth.tenantId,
          userId: auth.userId,
          textVersion: input.textVersion,
          accepted: input.accepted,
          at: input.accepted
            ? now
            : new Date(Math.min(now.getTime(), Date.parse(input.answeredAt ?? now.toISOString()))),
          receivedAt: now,
          deviceId: auth.devicePk ?? null,
          appVersion,
        },
      });
      if (!input.accepted) await tx.roadPath.deleteMany({ where: { userId: auth.userId } });
      await this.audit.record(tx, {
        tenantId: auth.tenantId,
        actorUserId: auth.userId,
        // administrators read this log: it says that the person answered, never what (the evidence is the table above)
        action: 'tracking.route_sharing_answered',
        entity: 'user',
        entityId: auth.userId,
        after: { textVersion: input.textVersion },
        metadata: { sensitive: true, deviceId: auth.devicePk ?? null },
      });
      return this.stateOf(tx, auth);
    });
  }

  // ── the day ──
  private async load(tx: Tx, tenantId: string, userId: string, day: IsoDay) {
    const tz = await this.att.tz(tx, tenantId);
    const raw = await this.admin.samples(tx, userId, startOfDayIn(day, tz), startOfDayIn(addDays(day, 1), tz));
    const { p } = await this.tracking.policyOf(tx, tenantId, userId);
    const all: TP[] = filterTrack(
      raw.map((r) => ({ t: r.t.getTime(), lat: r.lat, lng: r.lng, acc: r.acc, mock: r.mock, lowAccuracy: r.low })),
      p,
    ).kept;
    const allowed = new Set(shareable(all, await this.answers(tx, userId), ROUTE_SHARING_TEXT_VERSION));
    return { all, allowed, hash: inputHash(all, allowed) };
  }

  async path(auth: AuthContext, q: z.infer<typeof RoadPathQuery>) {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const visible = this.scope.visible(auth, PERM.gpsTimelineView);
      if (!(await this.scope.isVisible(tx, visible, q.userId))) throw new AppError('NOT_FOUND', 'Employee not found');
      await this.admin.access(tx, auth, 'TIMELINE_VIEW', q.userId, { from: q.date, to: q.date });
      const nothing = (status: 'UNAVAILABLE' | 'DAY_OPEN' | 'NO_POINTS' | 'PENDING' | 'FAILED' | 'LIMIT') => ({
        status,
        segments: [] as RoadSegment[],
        simulated: false,
      });
      const s = await this.settings.effectiveFor(tx, auth.tenantId);
      if (!s.roadsEnabled || !s.roadsKey || !s.webKey) return nothing('UNAVAILABLE');
      const tz = await this.att.tz(tx, auth.tenantId);
      if (q.date >= todayIn(tz)) return nothing('DAY_OPEN');
      const d = await this.load(tx, auth.tenantId, q.userId, q.date);
      if (d.all.length < 2) return nothing('NO_POINTS');
      if (d.allowed.size < 2) return nothing('UNAVAILABLE');
      const where = { tenantId_userId_date: { tenantId: auth.tenantId, userId: q.userId, date: dayToDate(q.date) } };
      const row = await tx.roadPath.findUnique({ where });
      const now = Date.now();
      if (
        row?.status === 'READY' &&
        row.inputHash === d.hash &&
        now - row.computedAt!.getTime() < KEEP_DAYS * 86_400_000
      )
        return { status: 'READY' as const, segments: row.segments as RoadSegment[], simulated: row.simulated };
      if (row?.inputHash === d.hash && row.status !== 'READY') {
        const waits =
          row.status === 'PENDING' || now - row.requestedAt.getTime() < RETRY_MS || row.attempts >= MAX_ATTEMPTS;
        if (waits) return nothing(row.status as 'PENDING' | 'FAILED' | 'LIMIT');
      }
      const fresh = {
        status: 'PENDING',
        inputHash: d.hash,
        segments: [],
        errorCode: null,
        claimedAt: null,
        requestedAt: new Date(),
      };
      await tx.roadPath.upsert({
        where,
        create: { tenantId: auth.tenantId, userId: q.userId, date: dayToDate(q.date), ...fresh },
        update: { ...fresh, computedAt: null, ...(row?.inputHash === d.hash ? {} : { attempts: 0 }) },
      });
      return nothing('PENDING');
    });
  }

  /** Waiting days of one organization. Requests go out between the transactions, never inside one. */
  async process(inTx: StepTx, tenantId: string, today: IsoDay): Promise<Record<string, number>> {
    const n = { roadsReady: 0, roadsFailed: 0, roadsLimited: 0, roadsRequests: 0, roadsStopped: 0 };
    const free = () => ({
      status: 'PENDING',
      OR: [{ claimedAt: null }, { claimedAt: { lt: new Date(Date.now() - CLAIM_MS) } }],
    });
    const waiting = await inTx(async (tx) => {
      // Google refused this key or its limit is reached: the days wait, nothing is asked for an hour
      const { problem } = await this.settings.effectiveFor(tx, tenantId);
      if (problem && Date.now() - problem.at.getTime() < RETRY_MS) return [];
      return tx.roadPath.findMany({
        where: free(),
        orderBy: { requestedAt: 'asc' },
        take: PER_RUN,
        select: { userId: true, date: true },
      });
    });
    for (const w of waiting) {
      const where = { tenantId_userId_date: { tenantId, userId: w.userId, date: w.date } };
      const start = await inTx(async (tx) => {
        // one statement: of two runs at the same moment only one gets the day
        const mine = await tx.roadPath.updateMany({
          where: { userId: w.userId, date: w.date, ...free() },
          data: { claimedAt: new Date() },
        });
        if (!mine.count) return null;
        const s = await this.settings.effectiveFor(tx, tenantId);
        const d = await this.load(tx, tenantId, w.userId, dateToDay(w.date));
        if (!s.roadsEnabled || !s.roadsKey || !s.webKey || d.allowed.size < 2) {
          await tx.roadPath.deleteMany({ where: { userId: w.userId, date: w.date } });
          return null;
        }
        const parts = pieces(d.all, d.allowed).map((x) => ({ ...x, chunks: x.share ? chunksOf(x.points) : [] }));
        const need = parts.reduce((a, x) => a + x.chunks.length, 0);
        // the limit counts what is about to be sent; one statement, so two runs can never pass it together
        const ok = await tx.$executeRaw`
          INSERT INTO road_usage_daily (tenant_id, date, requests)
          SELECT ${tenantId}::uuid, ${today}::date, ${need}::int WHERE ${need}::int <= ${s.dailyLimit}::int
          ON CONFLICT (tenant_id, date) DO UPDATE SET requests = road_usage_daily.requests + EXCLUDED.requests
            WHERE road_usage_daily.requests + EXCLUDED.requests <= ${s.dailyLimit}::int`;
        if (!ok) {
          await tx.roadPath.update({ where, data: { status: 'LIMIT', claimedAt: null, requestedAt: new Date() } });
          n.roadsLimited++;
          return null;
        }
        return { parts, need, hash: d.hash };
      });
      if (!start) continue;
      const segments: RoadSegment[] = [];
      let error: RoadsErrorCode | 'WITHDRAWN' | null = null;
      let sent = 0;
      let used = '';
      try {
        for (const part of start.parts) {
          if (!part.share) {
            segments.push({ kind: 'RECORDED', points: part.points.map(({ lat, lng }) => ({ lat, lng })) });
            continue;
          }
          const got = [];
          for (const chunk of part.chunks) {
            // the answer, the switch and the key as they are now, right before each request
            const key = await inTx((tx) => this.keyNow(tx, tenantId, w.userId));
            if (!key) {
              error = 'WITHDRAWN';
              break;
            }
            used = key;
            sent++;
            n.roadsRequests++;
            got.push(
              await this.adapter.snap(
                chunk.map(({ lat, lng }) => ({ lat, lng })),
                key,
              ),
            );
          }
          if (error) break;
          segments.push(...stitch(part.chunks, got));
        }
      } catch (e) {
        error = e instanceof RoadsError ? e.code : 'UNAVAILABLE';
      }
      const stop = error === 'KEY_REFUSED' || error === 'QUOTA' ? error : null;
      await inTx(async (tx) => {
        await lockUser(tx, w.userId);
        if (sent < start.need)
          // what was never sent does not count
          await tx.$executeRaw`
            UPDATE road_usage_daily SET requests = greatest(0, requests - ${start.need - sent}::int)
            WHERE tenant_id = ${tenantId}::uuid AND date = ${today}::date`;
        if (used) await this.settings.setProblem(tx, tenantId, stop, used);
        // withdrawn or switched off meanwhile: nothing is kept
        if (!(await this.keyNow(tx, tenantId, w.userId))) {
          await tx.roadPath.deleteMany({ where: { userId: w.userId, date: w.date } });
          return;
        }
        await tx.roadPath.updateMany({
          where: { userId: w.userId, date: w.date, status: 'PENDING', inputHash: start.hash },
          data: stop
            ? { claimedAt: null, errorCode: stop } // not this day's fault: it keeps waiting
            : error
              ? {
                  status: 'FAILED',
                  claimedAt: null,
                  errorCode: error,
                  requestedAt: new Date(),
                  // the same points would be refused again
                  attempts: error === 'BAD_POINTS' ? MAX_ATTEMPTS : { increment: 1 },
                }
              : {
                  status: 'READY',
                  claimedAt: null,
                  segments,
                  simulated: this.adapter.simulated,
                  errorCode: null,
                  computedAt: new Date(),
                },
        });
      });
      if (stop) {
        n.roadsStopped++;
        logger.warn({ tenantId, code: stop }, 'Google Roads stopped for this organization');
        break;
      }
      if (error) n.roadsFailed++;
      else n.roadsReady++;
    }
    return n;
  }

  private async keyNow(tx: Tx, tenantId: string, userId: string): Promise<string | null> {
    const s = await this.settings.effectiveFor(tx, tenantId);
    const a = currentAnswer(await this.answers(tx, userId), ROUTE_SHARING_TEXT_VERSION);
    return s.roadsEnabled && s.webKey && a?.accepted ? s.roadsKey : null;
  }

  /** Google's 30 days, and never longer than the raw points the line was made from. */
  private async purge(tx: Tx, tenantId: string, day: IsoDay, now: Date) {
    const s = await this.settings.effectiveFor(tx, tenantId);
    const usable = s.roadsEnabled && !!s.roadsKey && !!s.webKey;
    const old = await tx.roadPath.deleteMany({
      where: {
        OR: [
          ...(usable ? [] : [{ tenantId }]), // e.g. the default key was removed
          { computedAt: { lt: new Date(now.getTime() - KEEP_DAYS * 86_400_000) } },
          { date: { lt: dayToDate(addDays(day, -(await this.admin.rawRetentionDays(tx, tenantId)))) } },
        ],
      },
    });
    await tx.roadUsageDaily.deleteMany({ where: { date: { lt: dayToDate(addDays(day, -90)) } } });
    return { purgedRoadPaths: old.count };
  }
}
