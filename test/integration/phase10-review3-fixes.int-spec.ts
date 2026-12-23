import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import pg from 'pg';
import { inject } from 'vitest';
import { FilesService } from '../../src/files/files.service.js';
import { FileParents } from '../../src/files/file-parents.js';
import { PrismaService } from '../../src/prisma/prisma.service.js';
import { plainJpeg, sha256 } from '../support/files.js';
import {
  createHarness,
  describeDb,
  type Harness,
  login,
  type Session,
  seedTestTenant,
  syncOp,
} from '../support/harness.js';

/**
 * PHASE10_CONTRACT §11.10.y — code review 3 C (P10-BF65): flags are written as changes, never as a whole list read
 * earlier, so evidence bookkeeping (which keeps the version) and field writers running at the same time lose nothing.
 * Real concurrency: one transaction holds the row lock while the other request runs and waits on it.
 */
const api = '/api/v1';
type Res = { status: string; serverRecord?: Record<string, unknown>; error?: { code: string } };
type Ticket = { fileId: string; url: string; headers: Record<string, string> };
const PENDING = 'EVIDENCE_PENDING_UPLOAD';

describeDb('Phase 10 — code review 3 C: concurrent flag writers', () => {
  let h: Harness;
  let A: Awaited<ReturnType<typeof seedTestTenant>>;
  let field: Session;
  let mgrPhone: Session;
  const AT = { lat: 19.9975, lng: 73.7898 };
  const near = { checkInLat: 19.9976, checkInLng: 73.7899 };

  const push = async (ops: Record<string, unknown>[], s: Session) =>
    (
      await h
        .http()
        .post(`${api}/mobile/sync/push`)
        .set({ ...s.headers, 'Idempotency-Key': randomUUID() })
        .send({ operations: ops })
        .expect(200)
    ).body.data.results as Res[];
  const local = (url: string) => {
    const u = new URL(url);
    return u.pathname + u.search;
  };
  /** presign + PUT (the upload is complete only after `complete`). */
  const stage = async (s: Session, fileId: string, purpose: string, parent: { type: string; id: string }) => {
    const body = plainJpeg(`file ${fileId}`);
    const r = await h
      .http()
      .post(`${api}/files/presign-upload`)
      .set({ ...s.headers, 'Idempotency-Key': randomUUID() })
      .send({ fileId, purpose, mime: 'image/jpeg', sizeBytes: body.length, sha256: sha256(body), parent });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    const t = r.body.data as Ticket;
    await h.http().put(local(t.url)).set('Content-Type', 'image/jpeg').send(body).expect(200);
    return () =>
      h
        .http()
        .post(`${api}/files/${fileId}/complete`)
        .set(s.headers)
        .send({ sha256: sha256(body) });
  };
  /** Waits until some session waits for a row lock on `table` (the other request is blocked by our transaction). */
  const blockedOn = async (table: string) => {
    for (let i = 0; i < 200; i++) {
      const [r] = await h.owner.$queryRaw<{ n: bigint }[]>`
        SELECT count(*) AS n FROM pg_stat_activity
         WHERE wait_event_type = 'Lock' AND query ILIKE ${`%${table}%`}`;
      if (Number(r!.n) > 0) return;
      await new Promise((res) => setTimeout(res, 25));
    }
    throw new Error(`nobody waited on ${table}`);
  };
  const flagsOf = async (table: 'attendance' | 'visit', id: string) =>
    table === 'attendance'
      ? (await h.owner.attendanceDay.findUniqueOrThrow({ where: { id } })).flags
      : (await h.owner.visit.findUniqueOrThrow({ where: { id } })).flags;

  beforeAll(async () => {
    h = await createHarness();
    A = await seedTestTenant(h, 'P10R');
    field = await login(h, A.code);
    mgrPhone = await login(h, A.code, '9876543211');
  });
  afterAll(async () => h?.close());

  it('a check-out that read the day before the selfie arrived does not bring EVIDENCE_PENDING_UPLOAD back', async () => {
    const selfie = randomUUID();
    const [ci] = await push(
      [syncOp({ entity: 'attendance', op: 'CREATE', payload: { date: A.today, ...near, selfieFileId: selfie } })],
      field,
    );
    expect(ci!.status, JSON.stringify(ci)).toBe('ACCEPTED');
    const id = ci!.serverRecord!.id as string;
    const version = ci!.serverRecord!.version as number;
    expect(await flagsOf('attendance', id)).toContain(PENDING);
    await stage(field, selfie, 'ATTENDANCE_SELFIE', { type: 'attendance_day', id });

    let checkOut: Promise<Res[]> | null = null;
    // the upload's bookkeeping holds the day; the check-out reads the day (flag still set) and waits to write it
    await h.owner.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT 1 FROM attendance_days WHERE id = ${id}::uuid FOR UPDATE`;
        checkOut = push(
          [
            syncOp({
              entity: 'attendance',
              entityId: id,
              op: 'UPDATE',
              baseVersion: version,
              payload: { checkOut: true, checkOutLat: near.checkInLat, checkOutLng: near.checkInLng },
            }),
          ],
          field,
        );
        await blockedOn('attendance_days');
        await tx.fileMetadata.update({ where: { id: selfie }, data: { status: 'READY' } });
        await h.app.get(FileParents).get('attendance_day')!.onReady!(tx, id);
      },
      { timeout: 20_000 },
    );
    const [co] = await checkOut!;
    expect(co!.status, JSON.stringify(co)).toBe('ACCEPTED');
    const day = await h.owner.attendanceDay.findUniqueOrThrow({ where: { id } });
    expect(day.checkOutAt).not.toBeNull();
    expect(day.flags).not.toContain(PENDING);
  });

  it('the upload bookkeeping that waited for a writer keeps the flag the writer added', async () => {
    const selfie = randomUUID();
    const [ci] = await push(
      [syncOp({ entity: 'attendance', op: 'CREATE', payload: { date: A.today, ...near, selfieFileId: selfie } })],
      mgrPhone,
    );
    expect(ci!.status, JSON.stringify(ci)).toBe('ACCEPTED');
    const id = ci!.serverRecord!.id as string;
    const complete = await stage(mgrPhone, selfie, 'ATTENDANCE_SELFIE', { type: 'attendance_day', id });

    let done: Promise<{ status: number }> | null = null;
    // a writer holds the day and adds a flag; the upload completes meanwhile and its bookkeeping waits for the day
    await h.owner.$transaction(
      async (tx) => {
        await tx.$queryRaw`UPDATE attendance_days SET flags = array_append(flags, 'LOW_ACCURACY') WHERE id = ${id}::uuid`;
        done = complete().then((r) => r); // supertest sends on then()
        await blockedOn('attendance_days');
      },
      { timeout: 20_000 },
    );
    expect((await done!).status).toBe(200);
    const flags = await flagsOf('attendance', id);
    expect(flags).toContain('LOW_ACCURACY');
    expect(flags).not.toContain(PENDING);
  });

  it('visits: the photo upload that waited for a writer keeps its flag and clears EVIDENCE_PENDING_UPLOAD', async () => {
    const v = A.visitIds[0]!;
    const X = randomUUID();
    const act = async (action: string, payload: Record<string, unknown>) => {
      const cur = await h.owner.visit.findUniqueOrThrow({ where: { id: v } });
      return (
        await push(
          [syncOp({ entity: 'visit', entityId: v, op: 'ACTION', action, baseVersion: cur.version, payload })],
          field,
        )
      )[0]!;
    };
    expect((await act('check_in', AT)).status).toBe('ACCEPTED');
    const c = await act('complete', { ...AT, photoFileIds: [X] });
    expect(c.status, JSON.stringify(c)).toBe('ACCEPTED');
    expect(await flagsOf('visit', v)).toContain(PENDING);
    const complete = await stage(field, X, 'VISIT_PHOTO', { type: 'visit', id: v });
    let done: Promise<{ status: number }> | null = null;
    await h.owner.$transaction(
      async (tx) => {
        await tx.$queryRaw`UPDATE visits SET flags = array_append(flags, 'CLOCK_SKEW') WHERE id = ${v}::uuid`;
        done = complete().then((r) => r); // supertest sends on then()
        await blockedOn('visits');
      },
      { timeout: 20_000 },
    );
    expect((await done!).status).toBe(200);
    const flags = await flagsOf('visit', v);
    expect(flags).toContain('CLOCK_SKEW');
    expect(flags).not.toContain(PENDING);
  });

  it('repair (hourly, repeatable): rows stuck with EVIDENCE_PENDING_UPLOAD although their files arrived are cleared', async () => {
    const stuckVisit = A.visitIds[1]!;
    const pendingVisit = A.visitIds[2]!;
    const pendingFile = randomUUID();
    await h.owner.visit.update({
      where: { id: stuckVisit },
      data: { flags: [PENDING, 'EVIDENCE_MISSING', 'OFFLINE'] },
    });
    await h.owner.visit.update({ where: { id: pendingVisit }, data: { flags: [PENDING] } });
    await h.owner.fileMetadata.create({
      data: {
        id: pendingFile,
        tenantId: A.tenantId,
        ownerUserId: A.userId,
        purpose: 'VISIT_PHOTO',
        status: 'PENDING_UPLOAD',
        parentType: 'visit',
        parentId: pendingVisit,
        storageKey: `test/${pendingFile}`,
      },
    });
    const day = await h.owner.attendanceDay.findFirstOrThrow({
      where: { tenantId: A.tenantId, userId: A.userId, deletedAt: null },
    });
    await h.owner.attendanceDay.update({ where: { id: day.id }, data: { flags: [...day.flags, PENDING] } });
    const before = await h.owner.visit.findUniqueOrThrow({ where: { id: stuckVisit } });
    const run = () =>
      h.app.get(PrismaService).withTenant(A.tenantId, (tx) => h.app.get(FilesService).repairPendingFlags(tx));
    expect(await run()).toBe(2);
    const after = await h.owner.visit.findUniqueOrThrow({ where: { id: stuckVisit } });
    // EVIDENCE_MISSING (evidence never taken) and other flags stay; bookkeeping keeps the version, moves updatedAt
    expect(after.flags).toEqual(['EVIDENCE_MISSING', 'OFFLINE']);
    expect(after.version).toBe(before.version);
    expect(after.updatedAt.getTime()).toBeGreaterThan(before.updatedAt.getTime());
    expect(await flagsOf('visit', pendingVisit)).toEqual([PENDING]);
    expect(await flagsOf('attendance', day.id)).not.toContain(PENDING);
    expect(await run()).toBe(0);
  });

  describe('migration 20270206600000: plan_daily_own of a database that ran the older migration text', () => {
    const sql = readFileSync(
      'prisma/migrations/20270206600000_phase10_own_day_plan_rule_priority/migration.sql',
      'utf8',
    );
    const old = JSON.parse(/INSERT INTO "_p10_old" VALUES \('(.*)'::jsonb\);/.exec(sql)![1]!) as Record<
      string,
      unknown
    >;
    const run = async () => {
      const c = new pg.Client({ connectionString: inject('ownerUrl') });
      await c.connect();
      try {
        await c.query(sql);
      } finally {
        await c.end();
      }
    };
    const rule = async (tenantId: string) => {
      const r = await h.owner.approvalRule.findFirstOrThrow({ where: { tenantId, key: 'plan_daily_own' } });
      const v1 = await h.owner.approvalRuleVersion.findFirstOrThrow({
        where: { tenantId, ruleKey: 'plan_daily_own', version: 1 },
      });
      return { r, v1 };
    };
    const asOld = async (tenantId: string, extra: { createdBy?: string } = {}) => {
      const { r } = await rule(tenantId);
      await h.owner.approvalRule.update({
        where: { id: r.id },
        data: { draft: old as never, draftDirty: false, version: 1, publishedVersion: 1, createdBy: null, ...extra },
      });
      await h.owner.approvalRuleVersion.updateMany({
        where: { tenantId, ruleKey: 'plan_daily_own', version: 1 },
        data: { definition: old as never, publishedBy: null },
      });
    };

    it('the untouched old default goes to -1000 (draft and version 1); a saved rule stays; a second run changes nothing', async () => {
      expect(old.priority).toBe(0);
      const Z = await seedTestTenant(h, 'P10Z');
      await asOld(A.tenantId);
      await asOld(Z.tenantId, { createdBy: A.userId }); // saved by the organization
      await run();
      const a = await rule(A.tenantId);
      expect((a.r.draft as { priority: number }).priority).toBe(-1000);
      expect((a.v1.definition as { priority: number }).priority).toBe(-1000);
      expect({ ...(a.r.draft as object), priority: 0 }).toEqual(old);
      const z = await rule(Z.tenantId);
      expect((z.r.draft as { priority: number }).priority).toBe(0);
      expect((z.v1.definition as { priority: number }).priority).toBe(0);
      await run();
      expect(((await rule(A.tenantId)).r.draft as { priority: number }).priority).toBe(-1000);
      expect(((await rule(Z.tenantId)).r.draft as { priority: number }).priority).toBe(0);
    });
  });
});
