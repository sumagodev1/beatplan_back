import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { z } from 'zod';
import { DEMO, seedDemo, todayInTz } from '../../prisma/seed-demo.js';
import { PULL_DATASETS } from '../../src/contracts/sync.js';
import { BeatRecord } from '../../src/contracts/beats.js';
import { EntityRecord } from '../../src/contracts/entities.js';
import { ExpenseClaimRow } from '../../src/contracts/expenses.js';
import { LeaveRequestRow } from '../../src/contracts/leave.js';
import { WorkPlanDetail } from '../../src/contracts/planning.js';
import {
  AttendanceRecord,
  CustomerRecord,
  MasterValueRecord,
  TerminologyRecord,
  VisitRecord,
} from '../../src/contracts/records.js';
import { TaskRecord } from '../../src/contracts/tasks.js';
import { createHarness, describeDb, type Harness, login, syncOp } from '../support/harness.js';

/**
 * Simulator report C2a: every pull dataset's records carry EVERY top-level key of their contract schema (optional keys
 * included, null when empty) — a field the mapper forgets (attendance.fieldWorkStartedAt) can no longer slip through.
 * Keys a dataset leaves out on purpose are listed below with the reason.
 */
const api = '/api/v1';
const SCHEMAS: Record<(typeof PULL_DATASETS)[number], z.ZodObject | null> = {
  customers: CustomerRecord,
  visits: VisitRecord,
  attendance: AttendanceRecord,
  masters: MasterValueRecord,
  terminology: TerminologyRecord,
  beats: BeatRecord,
  plans: WorkPlanDetail,
  leave: LeaveRequestRow,
  tasks: TaskRecord,
  expenses: ExpenseClaimRow,
  entity_records: EntityRecord,
};
/** dataset → key → why the pull leaves it out */
const NOT_ON_THE_PULL: Partial<Record<(typeof PULL_DATASETS)[number], Record<string, string>>> = {
  // §4.2d (B6d): sent only when true, so that released apps see no new key with a false value
  visits: {
    checkInDistanceOver: 'only when the distance is above the limit',
    checkInDistanceRounded: 'only when the distance was rounded up',
    positionsHidden: 'only when a stored position was left out',
  },
  attendance: { positionsHidden: 'only when a stored position was left out' },
  entity_records: {
    sla: 'a running timer (overdue flips without any record write, so an offline copy would go stale); GET /entities/:key/records/:id returns it',
  },
};
/** Datasets the DEMO field user must receive at least one record of (the others are checked when present). */
const MUST_HAVE: (typeof PULL_DATASETS)[number][] = ['customers', 'visits', 'attendance', 'masters', 'terminology'];

describeDb('Phase 10 — pull records match their contract schemas (simulator report C2a)', () => {
  let h: Harness;
  beforeAll(async () => {
    h = await createHarness();
  });
  afterAll(async () => h?.close());

  it('every top-level schema key is present on every pulled record of every dataset', async () => {
    await seedDemo(h.owner);
    const t = await h.owner.tenant.findFirstOrThrow({ where: { code: DEMO.orgCode } });
    const me = await h.owner.user.findFirstOrThrow({ where: { tenantId: t.id, mobile: DEMO.mobile } });
    // DEMO allows one device per person and other suites sign Rahul in too: their test devices are revoked first (the
    // limit counts status ACTIVE)
    await h.owner.device.updateMany({
      where: { tenantId: t.id, userId: me.id, status: 'ACTIVE' },
      data: { status: 'REVOKED', revokedAt: new Date() },
    });
    // the DEMO no longer grants shelf checks to the Field Employee (role channel, simulator run 2): a test role does
    const shelf =
      (await h.owner.role.findFirst({ where: { tenantId: t.id, key: 'SHELF_T' } })) ??
      (await h.owner.role.create({
        data: {
          tenantId: t.id,
          key: 'SHELF_T',
          name: 'Shelf checks (test)',
          permissionKeys: ['entity.shelf_check.view', 'entity.shelf_check.create', 'entity.shelf_check.update'],
          status: 'ACTIVE',
          dataScope: 'OWN',
          calculatedChannel: 'MOBILE',
          confirmedChannel: 'MOBILE',
        },
      }));
    if (!(await h.owner.userRole.findFirst({ where: { tenantId: t.id, userId: me.id, roleId: shelf.id } })))
      await h.owner.userRole.create({ data: { tenantId: t.id, userId: me.id, roleId: shelf.id } });
    const s = await login(h, DEMO.orgCode, DEMO.mobile);
    // one record of each offline kind with its Phase 10 fields set
    await h
      .http()
      .post(`${api}/mobile/sync/push`)
      .set(s.headers)
      .send({
        operations: [
          syncOp({
            entity: 'entity_record',
            op: 'CREATE',
            payload: { entityKey: 'shelf_check', data: { outlet: 'Contract', facings: 3 } },
          }),
        ],
      })
      .expect(200);
    // the DEMO writes Rahul's day only once its 09:05 check-in has passed (it never seeds a time later than now): from
    // 00:00 to 09:05 in the organization's timezone there is none yet, so the contract test writes one for the
    // organization day, as the check-in does
    const today = todayInTz(t.timezone);
    if (!(await h.owner.attendanceDay.findFirst({ where: { tenantId: t.id, userId: me.id, deletedAt: null } })))
      await h.owner.attendanceDay.create({
        data: {
          id: randomUUID(),
          tenantId: t.id,
          userId: me.id,
          date: new Date(`${today}T00:00:00.000Z`),
          checkInAt: new Date(Date.now() - 60_000),
          checkInLat: 19.9975,
          checkInLng: 73.7898,
          checkInAccuracyM: 12,
          source: 'SYNC',
          createdBy: me.id,
          updatedBy: me.id,
        },
      });
    await h.owner.attendanceDay.updateMany({
      where: { tenantId: t.id, userId: me.id, deletedAt: null, checkInAt: { not: null } },
      data: { fieldWorkStartedAt: new Date() },
    });
    const missing: string[] = [];
    const counts: Record<string, number> = {};
    for (const ds of PULL_DATASETS) {
      const schema = SCHEMAS[ds];
      if (!schema) continue;
      const keys = Object.keys(schema.shape);
      let cursor: string | undefined;
      counts[ds] = 0;
      for (let i = 0; i < 50; i++) {
        const d = (
          await h
            .http()
            .get(`${api}/mobile/sync/pull?dataset=${ds}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`)
            .set(s.headers)
            .expect(200)
        ).body.data as {
          changes: { deleted: boolean; record?: Record<string, unknown> }[];
          nextCursor: string;
          hasMore: boolean;
        };
        for (const c of d.changes) {
          if (c.deleted || !c.record) continue;
          counts[ds]++;
          for (const k of keys) if (!(k in c.record) && !NOT_ON_THE_PULL[ds]?.[k]) missing.push(`${ds}.${k}`);
        }
        if (!d.hasMore) break;
        cursor = d.nextCursor;
      }
    }
    expect([...new Set(missing)]).toEqual([]);
    for (const ds of MUST_HAVE) expect(counts[ds], ds).toBeGreaterThan(0);
    // the attendance day carries the start (C2a)
    const att = (await h.http().get(`${api}/mobile/sync/pull?dataset=attendance`).set(s.headers).expect(200)).body.data
      .changes as { record?: { fieldWorkStartedAt?: string | null } }[];
    expect(att.some((c) => typeof c.record?.fieldWorkStartedAt === 'string')).toBe(true);
    // upgrade: a phone that already pulled the day (cursor at the end) receives it again after the resend migration
    let end: string | undefined;
    for (let i = 0; i < 20; i++) {
      const d = (
        await h
          .http()
          .get(`${api}/mobile/sync/pull?dataset=attendance${end ? `&cursor=${encodeURIComponent(end)}` : ''}`)
          .set(s.headers)
          .expect(200)
      ).body.data as { nextCursor: string; hasMore: boolean };
      end = d.nextCursor;
      if (!d.hasMore) break;
    }
    const before = await h.owner.attendanceDay.findFirstOrThrow({
      where: { tenantId: t.id, userId: me.id, fieldWorkStartedAt: { not: null } },
    });
    const sql = readFileSync('prisma/migrations/20270205700000_phase10_attendance_resend/migration.sql', 'utf8');
    await h.owner.$executeRawUnsafe(sql.slice(sql.indexOf('DO $$')));
    // all pages: the DEMO person has more days than one page holds, in the order of their ids
    const again: { id: string; version: number; record?: { fieldWorkStartedAt?: string | null } }[] = [];
    for (let i = 0; i < 20; i++) {
      const d = (
        await h
          .http()
          .get(`${api}/mobile/sync/pull?dataset=attendance&cursor=${encodeURIComponent(end!)}`)
          .set(s.headers)
          .expect(200)
      ).body.data as { changes: typeof again; nextCursor: string; hasMore: boolean };
      again.push(...d.changes);
      end = d.nextCursor;
      if (!d.hasMore) break;
    }
    expect(again.find((c) => c.id === before.id)).toMatchObject({
      version: before.version,
      record: { fieldWorkStartedAt: before.fieldWorkStartedAt!.toISOString() },
    });
    process.stderr.write(`\n[sync-contract] records checked per dataset: ${JSON.stringify(counts)}\n`);
  }, 180_000);
});
