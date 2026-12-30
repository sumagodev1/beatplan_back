import { randomUUID } from 'node:crypto';
import { Injectable, type OnModuleInit } from '@nestjs/common';
import { AuditService } from '../common/audit/audit.service.js';
import { addDays, dateToDay, dayToDate, todayIn, type IsoDay } from '../common/dates.js';
import { logger } from '../common/logging/logger.js';
import { type AttendanceDay, Prisma } from '../generated/prisma/client.js';
import { FieldMaintenanceJob } from '../jobs/field-jobs.js';
import { STEP_CHUNK, type StepTx } from '../jobs/tenant-steps.job.js';
import type { Tx } from '../prisma/prisma.service.js';
import { EntitlementService } from '../saas/entitlement.service.js';
import {
  activeOnSql,
  ATTENDANCE_MODULE,
  AttendanceContext,
  attendanceEmployeeSql,
  attPolicy,
} from './attendance-context.js';

/** Technical limits of the day close (PHASE11_CONTRACT §2.6), not organization policy. */
export const DAY_CLOSE = {
  /** how far back missed days are closed: this month and the last one completely */
  catchUpDays: 62,
  /** how long missed days wait for the offline check-ins of the phones after a stop of the server */
  waitHours: 24,
  /** a stop longer than this, over a day's end, starts the wait */
  awayMinutes: 60,
  /** one run works no longer than this; the next one goes on */
  runSeconds: 60,
};

const NIL = '00000000-0000-0000-0000-000000000000';
const min = (a: IsoDay, b: IsoDay) => (a < b ? a : b);
const max = (a: IsoDay, b: IsoDay) => (a > b ? a : b);

type Wait = { from: IsoDay; to: IsoDay } | null;
type Begun = { tz: string; closedThrough: IsoDay; moduleOffThrough: IsoDay | null; wait: Wait };
type Row = Pick<AttendanceDay, 'id' | 'userId' | 'date'>;

/**
 * Closing a day: every expected person without a live row gets one — HOLIDAY or WEEKLY_OFF (source CALENDAR), LEAVE for
 * approved leave that has no row, otherwise ABSENT (source JOB). Two steps of field.maintenance (§2.6, module B3e):
 *  - `dayClose`, hourly: the last 3 days again (a cancelled leave leaves a day without a row), and today after the
 *    organization's auto check-out time;
 *  - `dayCloseCatchUp`, at every run: the days since the last closed one, oldest first, and the rows of days whose
 *    calendar changed afterwards.
 * Every transaction is one chunk of people; a run that stops anywhere is continued by the next one.
 */
@Injectable()
export class DayCloseService implements OnModuleInit {
  /** changed only by tests */
  readonly limits = { ...DAY_CLOSE };

  constructor(
    private readonly ctx: AttendanceContext,
    private readonly audit: AuditService,
    private readonly field: FieldMaintenanceJob,
    private readonly entitlements: EntitlementService,
  ) {}

  onModuleInit(): void {
    this.field.addStep({
      key: 'dayClose',
      order: 20,
      modules: [ATTENDANCE_MODULE],
      everyMinutes: 60,
      runChunked: async (inTx, tenantId, day, hhmm, now) => ({
        daysClosed: await this.dayCloseChunks(inTx, tenantId, day, hhmm, now),
      }),
    });
    this.field.addStep({
      key: 'dayCloseCatchUp',
      order: 21,
      // no `modules`: it also notes the days on which the module is off
      runChunked: (inTx, tenantId, day, _hhmm, now) => this.catchUp(inTx, tenantId, day, now),
    });
  }

  // ───────────────────────────── the last days and today ─────────────────────────────

  async dayCloseChunks(inTx: StepTx, tenantId: string, today: IsoDay, hhmm: string, now: Date): Promise<number> {
    const s = await this.begin(inTx, tenantId, today, now);
    const orgAuto = await inTx(async (tx) => {
      const org = await tx.tenant.findUniqueOrThrow({ where: { id: tenantId }, select: { policyDefaults: true } });
      return attPolicy(org.policyDefaults).autoCheckoutTime;
    });
    const days = [addDays(today, -3), addDays(today, -2), addDays(today, -1), ...(hhmm >= orgAuto ? [today] : [])];
    const idle = await inTx((tx) => this.idleDays(tx, tenantId, days, s.tz));
    let n = 0;
    for (const day of days) {
      if (waits(s.wait, day) || idle.has(day) || (s.moduleOffThrough && day <= s.moduleOffThrough)) continue;
      // after a wait this step can reach a missed day before the catch-up does: the day is caught up all the same, with
      // the longer window for corrections and its audit row
      const late = day > s.closedThrough && day < addDays(today, -1);
      const { created } = await this.closeDay(inTx, tenantId, s.tz, day, now, late ? { event: { catchUp: true } } : {});
      if (late && created) await inTx((tx) => this.caughtUp(tx, tenantId, day, created));
      n += created;
    }
    return n;
  }

  /** One transaction: the whole step (tests / small organizations). */
  async dayClose(tx: Tx, tenantId: string, today: IsoDay, hhmm: string, now: Date): Promise<number> {
    return this.dayCloseChunks((fn) => fn(tx), tenantId, today, hhmm, now);
  }

  // ───────────────────────────── missed days ─────────────────────────────

  async catchUp(inTx: StepTx, tenantId: string, today: IsoDay, now: Date): Promise<Record<string, number>> {
    const deadline = Date.now() + this.limits.runSeconds * 1000;
    const s = await this.begin(inTx, tenantId, today, now);
    const yesterday = addDays(today, -1);
    if (!(await this.entitlements.enabledModules(tenantId)).includes(ATTENDANCE_MODULE)) {
      // a day on which the module was off is never filled later
      await inTx(
        (tx) => tx.$executeRaw`
          UPDATE attendance_close_state
             SET closed_through = GREATEST(closed_through, ${yesterday}::date), day_rows = 0,
                 module_off_through = ${today}::date, updated_at = now()
           WHERE tenant_id = ${tenantId}::uuid`,
      );
      return {};
    }
    const counts = { daysCaughtUp: 0, rowsCaughtUp: 0, rowsRecalculated: 0 };
    let day = addDays(s.moduleOffThrough ? max(s.closedThrough, s.moduleOffThrough) : s.closedThrough, 1);
    if (day <= yesterday && !waits(s.wait, day)) {
      const first = addDays(today, -this.limits.catchUpDays);
      if (day < first) {
        const to = addDays(s.wait ? min(first, s.wait.from) : first, -1);
        await this.skipped(inTx, tenantId, day, to);
        day = addDays(to, 1);
      }
      const idle = await inTx((tx) => this.idleDays(tx, tenantId, daysOf(day, yesterday), s.tz));
      for (; day <= yesterday && !waits(s.wait, day); day = addDays(day, 1)) {
        if (!idle.has(day)) {
          const r = await this.closeDay(inTx, tenantId, s.tz, day, now, {
            count: true,
            deadline,
            ...(day < yesterday ? { event: { catchUp: true } } : {}),
          });
          counts.rowsCaughtUp += r.created;
          if (!r.done) return counts;
        }
        if (await this.closed(inTx, tenantId, day)) counts.daysCaughtUp++;
        if (Date.now() >= deadline) return counts;
      }
    }
    counts.rowsRecalculated = await this.refresh(inTx, tenantId, s.tz, today, now, deadline);
    return counts;
  }

  /**
   * Both steps begin here: the state of the organization, and after a stop of the server over a day's end the wait for
   * the phones. A closed day refuses their offline check-ins, so the missed days stay open for a while.
   */
  private async begin(inTx: StepTx, tenantId: string, today: IsoDay, now: Date): Promise<Begun> {
    return inTx(async (tx) => {
      const tz = await this.ctx.tz(tx, tenantId);
      await tx.$executeRaw`
        INSERT INTO attendance_close_state AS s (tenant_id, closed_through)
        VALUES (${tenantId}::uuid, ${addDays(today, -4)}::date)
        ON CONFLICT (tenant_id) DO UPDATE SET closed_through = EXCLUDED.closed_through WHERE s.closed_through IS NULL`;
      await tx.$queryRaw`SELECT 1 FROM attendance_close_state WHERE tenant_id = ${tenantId}::uuid FOR UPDATE`;
      const s = await tx.attendanceCloseState.findUniqueOrThrow({ where: { tenantId } });
      let wait: Wait =
        s.waitFrom && s.waitTo && s.waitUntil && now < s.waitUntil
          ? { from: dateToDay(s.waitFrom), to: dateToDay(s.waitTo) }
          : null;
      let until = wait ? s.waitUntil : null;
      const last = s.lastRunAt;
      const lastDay = last && todayIn(tz, last);
      if (last && lastDay! < today && now.getTime() - last.getTime() > this.limits.awayMinutes * 60_000) {
        wait = { from: wait ? min(wait.from, lastDay!) : lastDay!, to: addDays(today, -1) };
        until = new Date(now.getTime() + this.limits.waitHours * 3_600_000);
        logger.info({ tenantId, ...wait, until }, 'day close: missed days wait for the phones');
      }
      await tx.attendanceCloseState.update({
        where: { tenantId },
        data: {
          lastRunAt: now,
          waitFrom: wait && dayToDate(wait.from),
          waitTo: wait && dayToDate(wait.to),
          waitUntil: until,
          updatedAt: new Date(),
        },
      });
      return {
        tz,
        closedThrough: dateToDay(s.closedThrough!),
        moduleOffThrough: s.moduleOffThrough && dateToDay(s.moduleOffThrough),
        wait,
      };
    });
  }

  /** Days too old to be closed: they stay without rows ("no record"), and the audit log says so. */
  private async skipped(inTx: StepTx, tenantId: string, from: IsoDay, to: IsoDay): Promise<void> {
    await inTx(async (tx) => {
      const n = await tx.$executeRaw`
        UPDATE attendance_close_state SET closed_through = ${to}::date, day_rows = 0, updated_at = now()
         WHERE tenant_id = ${tenantId}::uuid AND closed_through < ${to}::date`;
      if (!n) return;
      logger.warn({ tenantId, from, to }, 'day close: days too old to be closed were left out');
      await this.audit.record(tx, {
        tenantId,
        actorUserId: null,
        action: 'attendance.day_close_skipped',
        entity: 'attendance',
        after: { from, to },
      });
    });
  }

  /** The day is closed for everybody; one audit row when it got rows. False = another run was faster. */
  private async closed(inTx: StepTx, tenantId: string, day: IsoDay): Promise<boolean> {
    return inTx(async (tx) => {
      const [s] = await tx.$queryRaw<{ n: number }[]>`
        SELECT day_rows AS n FROM attendance_close_state
         WHERE tenant_id = ${tenantId}::uuid AND closed_through < ${day}::date FOR UPDATE`;
      if (!s) return false;
      await tx.$executeRaw`
        UPDATE attendance_close_state SET closed_through = ${day}::date, day_rows = 0, updated_at = now()
         WHERE tenant_id = ${tenantId}::uuid`;
      if (s.n) await this.caughtUp(tx, tenantId, day, s.n);
      return true;
    });
  }

  private caughtUp(tx: Tx, tenantId: string, day: IsoDay, created: number): Promise<unknown> {
    return this.audit.record(tx, {
      tenantId,
      actorUserId: null,
      action: 'attendance.day_close_caught_up',
      entity: 'attendance',
      after: { date: day, created },
    });
  }

  /** Past days on which the organization did not operate from start to end: nobody could check in (§2.6). */
  private async idleDays(tx: Tx, tenantId: string, days: IsoDay[], tz: string): Promise<Set<IsoDay>> {
    if (!days.length) return new Set();
    const rows = await tx.$queryRaw<{ d: IsoDay }[]>`
      SELECT d.day::text AS d FROM unnest(${days}::date[]) AS d(day)
       CROSS JOIN LATERAL (SELECT (d.day::timestamp AT TIME ZONE ${tz}) AS s,
                                  ((d.day + 1)::timestamp AT TIME ZONE ${tz}) AS e) w
       WHERE COALESCE(
               (SELECT h.to_status::text FROM tenant_status_history h
                 WHERE h.tenant_id = ${tenantId}::uuid AND h.created_at <= w.s ORDER BY h.created_at DESC LIMIT 1),
               (SELECT h.from_status::text FROM tenant_status_history h
                 WHERE h.tenant_id = ${tenantId}::uuid AND h.created_at > w.s ORDER BY h.created_at LIMIT 1),
               'ACTIVE') NOT IN ('ACTIVE', 'TRIAL')
         AND NOT EXISTS (SELECT 1 FROM tenant_status_history h
                          WHERE h.tenant_id = ${tenantId}::uuid AND h.created_at > w.s AND h.created_at < w.e
                            AND h.to_status IN ('ACTIVE', 'TRIAL'))`;
    return new Set(rows.map((r) => r.d));
  }

  // ───────────────────────────── one day ─────────────────────────────

  private async closeDay(
    inTx: StepTx,
    tenantId: string,
    tz: string,
    day: IsoDay,
    now: Date,
    o: { deadline?: number; count?: true; event?: Record<string, unknown> },
  ): Promise<{ created: number; done: boolean }> {
    let created = 0;
    for (let after = NIL; ;) {
      const r = await inTx(async (tx) => {
        const x = await this.closeChunk(tx, tenantId, tz, day, now, after, o.event ?? {});
        if (o.count && x.created)
          await tx.$executeRaw`
            UPDATE attendance_close_state SET day_rows = day_rows + ${x.created} WHERE tenant_id = ${tenantId}::uuid`;
        return x;
      });
      created += r.created;
      if (!r.last) return { created, done: true };
      if (o.deadline && Date.now() >= o.deadline) return { created, done: false };
      after = r.last;
    }
  }

  /** Up to {@link STEP_CHUNK} people without a live row, each with their own calendar and policy. */
  private async closeChunk(
    tx: Tx,
    tenantId: string,
    tz: string,
    day: IsoDay,
    now: Date,
    after: string,
    event: Record<string, unknown>,
  ): Promise<{ created: number; last: string | null }> {
    const d = Prisma.sql`${day}::date`;
    const candidates = (
      await tx.$queryRaw<{ id: string }[]>`
        SELECT u.id::text FROM users u
         WHERE u.id > ${after}::uuid
           AND NOT EXISTS (SELECT 1 FROM attendance_days a
                            WHERE a.user_id = u.id AND a.date = ${d} AND a.deleted_at IS NULL)
           AND ${attendanceEmployeeSql(Prisma.sql`u.id`)} AND ${activeOnSql(Prisma.sql`u`, d, tz)}
         ORDER BY u.id LIMIT ${STEP_CHUNK}`
    ).map((p) => p.id);
    const last = candidates.length === STEP_CHUNK ? candidates[candidates.length - 1]! : null;
    if (!candidates.length) return { created: 0, last };
    // review re-check S2: under the day lock of each candidate (a check-in / leave decision of the day waits or has
    // committed), people who have a live row by now are skipped; one person never fails the chunk
    await this.ctx.lockDays(tx, candidates, day);
    const live = new Set(
      (
        await tx.attendanceDay.findMany({
          where: { userId: { in: candidates }, date: dayToDate(day), deletedAt: null },
          select: { userId: true },
        })
      ).map((r) => r.userId),
    );
    const ids = candidates.filter((u) => !live.has(u));
    if (!ids.length) return { created: 0, last };
    const cls = await this.ctx.classify(tx, day, ids);
    const policies = await this.ctx.policiesOf(tx, tenantId, ids);
    const masters = await this.ctx.masters(tx);
    // a removed row of the day (cancelled leave) comes back with its id, so phones get an update, not a twin
    const gone = await tx.attendanceDay.findMany({
      where: { userId: { in: ids }, date: dayToDate(day), deletedAt: { not: null }, checkInAt: null },
      orderBy: { updatedAt: 'desc' },
    });
    const goneOf = new Map<string, AttendanceDay>();
    for (const g of gone) if (!goneOf.has(g.userId)) goneOf.set(g.userId, g);
    const rows = ids.map((userId) => {
      const c = cls.get(userId);
      const prev = goneOf.get(userId);
      // approved leave without a row (the approval writes one): the row the approval would have written
      const leave = c?.leave ?? null;
      const base = {
        id: prev?.id ?? randomUUID(),
        userId,
        date: dayToDate(day),
        source: leave ? 'LEAVE' : c?.nonWorking ? 'CALENDAR' : 'JOB',
        checkInAt: null,
        checkOutAt: null,
        breakMinutes: 0,
        workTypeCode: null,
        flags: [] as string[],
        statusCode: null,
      };
      const st = {
        ...this.ctx.statusFields(base, { tz, policy: policies.get(userId)!, masters, cls: c, closed: true })!,
        leaveTypeCode: leave?.typeCode ?? null,
        note: leave && leave.part !== 'FULL' ? 'HALF_DAY' : null,
      };
      return { base, st, prev };
    });
    const written = new Set<string>();
    const fresh = rows.filter((r) => !r.prev);
    if (fresh.length)
      for (const r of await tx.attendanceDay.createManyAndReturn({
        select: { id: true },
        data: fresh.map(({ base, st }) => ({
          id: base.id,
          tenantId,
          userId: base.userId,
          date: base.date,
          source: base.source,
          ...st,
          version: 1,
          createdAt: now,
          updatedAt: now,
        })),
        skipDuplicates: true,
      }))
        written.add(r.id);
    // a removed row comes back only as it was read: still removed, same version, no check-in
    for (const { base, st, prev } of rows.filter((r) => r.prev)) {
      const n = await tx.attendanceDay.updateMany({
        where: { id: prev!.id, version: prev!.version, deletedAt: { not: null }, checkInAt: null },
        data: {
          deletedAt: null,
          source: base.source,
          checkInAt: null,
          checkOutAt: null,
          ...st,
          version: { increment: 1 },
          updatedAt: now,
        },
      });
      if (n.count === 1) written.add(base.id);
    }
    await this.events(
      tx,
      tenantId,
      now,
      rows
        .filter(({ base }) => written.has(base.id))
        .map(({ base, st }) => ({ day: base, data: { statusCode: st.statusCode, ...event } })),
    );
    return { created: written.size, last };
  }

  private events(tx: Tx, tenantId: string, at: Date, list: { day: Row; data: Record<string, unknown> }[]) {
    return this.ctx.events(
      tx,
      list.map(({ day, data }) => ({ tenantId, day, kind: 'DAY_CLOSED', at, source: 'JOB', data })),
    );
  }

  // ───────────────────────────── a calendar changed afterwards ─────────────────────────────

  /**
   * Holidays, weekly offs and calendars entered for days that are closed already (`refresh_from`, written by triggers in
   * the transaction of the change): only the rows this service wrote itself and nobody has worked on are calculated
   * again. A change that comes in meanwhile raises `refresh_rev`, and the days are read again.
   */
  private async refresh(
    inTx: StepTx,
    tenantId: string,
    tz: string,
    today: IsoDay,
    now: Date,
    deadline: number,
  ): Promise<number> {
    let changed = 0;
    for (;;) {
      const plan = await inTx(async (tx) => {
        const s = await tx.attendanceCloseState.findUniqueOrThrow({ where: { tenantId } });
        if (!s.refreshFrom) return null;
        const from = max(dateToDay(s.refreshFrom), addDays(today, -this.limits.catchUpDays));
        const days = await tx.$queryRaw<{ d: IsoDay }[]>`
          SELECT DISTINCT a.date AS day, a.date::text AS d FROM attendance_days a
           WHERE a.date BETWEEN ${from}::date AND ${today}::date AND ${PLACEHOLDER} ORDER BY 1`;
        return { rev: s.refreshRev, days: days.map((x) => x.d) };
      });
      if (!plan) return changed;
      const progress = (from: IsoDay | null) =>
        inTx(
          (tx) => tx.$executeRaw`
            UPDATE attendance_close_state SET refresh_from = ${from}::date, updated_at = now()
             WHERE tenant_id = ${tenantId}::uuid AND refresh_rev = ${plan.rev}`,
        );
      let current = true;
      for (const day of plan.days) {
        for (let after = NIL; ;) {
          const r = await inTx((tx) => this.refreshChunk(tx, tenantId, tz, day, now, after));
          changed += r.changed;
          if (!r.last) break;
          if (Date.now() >= deadline) return changed;
          after = r.last;
        }
        current = (await progress(addDays(day, 1))) === 1;
        if (!current) break;
        if (Date.now() >= deadline) return changed;
      }
      if (current && (await progress(null)) === 1) return changed;
      if (Date.now() >= deadline) return changed;
    }
  }

  private async refreshChunk(
    tx: Tx,
    tenantId: string,
    tz: string,
    day: IsoDay,
    now: Date,
    after: string,
  ): Promise<{ changed: number; last: string | null }> {
    const read = (who: Prisma.Sql) => tx.$queryRaw<{ id: string; user_id: string }[]>`
      SELECT a.id::text, a.user_id::text FROM attendance_days a
       WHERE a.date = ${day}::date AND ${PLACEHOLDER} AND ${who} ORDER BY a.user_id LIMIT ${STEP_CHUNK}`;
    const people = (await read(Prisma.sql`a.user_id > ${after}::uuid`)).map((r) => r.user_id);
    const last = people.length === STEP_CHUNK ? people[people.length - 1]! : null;
    if (!people.length) return { changed: 0, last };
    await this.ctx.lockDays(tx, people, day);
    // read again under the lock: a check-in or a leave may have taken the row meanwhile
    const still = await read(Prisma.sql`a.user_id = ANY(${people}::uuid[])`);
    const rows = await tx.attendanceDay.findMany({ where: { id: { in: still.map((r) => r.id) } } });
    const ids = rows.map((r) => r.userId);
    const cls = await this.ctx.classify(tx, day, ids);
    const policies = await this.ctx.policiesOf(tx, tenantId, ids);
    const masters = await this.ctx.masters(tx);
    const next = rows.flatMap((row) => {
      const c = cls.get(row.userId);
      const source = c?.nonWorking ? 'CALENDAR' : 'JOB';
      const policy = policies.get(row.userId)!;
      const st = this.ctx.statusFields({ ...row, source }, { tz, policy, masters, cls: c, closed: true })!;
      return st.statusCode === row.statusCode && source === row.source ? [] : [{ row, source, st }];
    });
    if (!next.length) return { changed: 0, last };
    const done = new Set(
      (
        await tx.$queryRaw<{ id: string }[]>`
          UPDATE attendance_days a
             SET source = v.source, status_code = v.st, status_codes = ARRAY[v.st], shift_id = v.shift,
                 expected_start = v.es, expected_end = v.ee, version = a.version + 1, updated_at = ${now}
            FROM unnest(${next.map((x) => x.row.id)}::uuid[], ${next.map((x) => x.row.version)}::int[],
                        ${next.map((x) => x.source)}::text[], ${next.map((x) => x.st.statusCode)}::text[],
                        ${next.map((x) => x.st.shiftId)}::uuid[], ${next.map((x) => x.st.expectedStart)}::timestamptz[],
                        ${next.map((x) => x.st.expectedEnd)}::timestamptz[]) AS v(id, ver, source, st, shift, es, ee)
           WHERE a.id = v.id AND a.version = v.ver AND ${PLACEHOLDER}
           RETURNING a.id::text`
      ).map((r) => r.id),
    );
    await this.events(
      tx,
      tenantId,
      now,
      next
        .filter((x) => done.has(x.row.id))
        .map(({ row, st }) => ({
          day: row,
          data: { statusCode: st.statusCode, previousStatusCode: row.statusCode, reason: 'CALENDAR' },
        })),
    );
    return { changed: done.size, last };
  }
}

/** A row (alias `a`) that only the day close wrote: no check-in, no correction, no leave. */
const PLACEHOLDER = Prisma.sql`a.deleted_at IS NULL AND a.check_in_at IS NULL AND a.source IN ('JOB', 'CALENDAR')`;

const waits = (w: Wait, day: IsoDay): boolean => !!w && day >= w.from && day <= w.to;
const daysOf = (from: IsoDay, to: IsoDay): IsoDay[] => {
  const out: IsoDay[] = [];
  for (let d = from; d <= to; d = addDays(d, 1)) out.push(d);
  return out;
};
