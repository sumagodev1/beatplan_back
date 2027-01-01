import { randomUUID } from 'node:crypto';
import { addDays, todayIn } from '../../src/common/dates.js';
import type { TenantStatus } from '../../src/generated/prisma/client.js';
import {
  FieldMaintenanceJob,
  FilesMaintenanceJob,
  LeaveAccrualJob,
  RoadsMaintenanceJob,
  TrackingMaintenanceJob,
} from '../../src/jobs/field-jobs.js';
import { InsightsFactsJob } from '../../src/jobs/insights-jobs.js';
import { type JobContext, SCHEDULED_JOBS, type ScheduledJob } from '../../src/jobs/scheduled-job.js';
import { type TenantStep, TenantStepsJob } from '../../src/jobs/tenant-steps.job.js';
import { MapSettingsService } from '../../src/maps/map-settings.service.js';
import { PrismaService } from '../../src/prisma/prisma.service.js';
import { createHarness, describeDb, type Harness, seedTestTenant } from '../support/harness.js';

const TZ = 'Asia/Kolkata';
const DAY = 86_400_000;
const LAT = 19.99;
const LNG = 73.78;

/**
 * What an organization was promised to be deleted after a time is deleted whatever its status is and whatever modules
 * it has; work for people is done only for the ones that operate (P11-K56).
 */
describeDb('Phase 11 — retention does not depend on the status of the organization', () => {
  let h: Harness;
  const today = todayIn(TZ);
  type Org = { tenantId: string; userId: string; day: string };
  const orgs: Record<string, Org> = {};
  const STATUS: Record<string, TenantStatus> = {
    active: 'ACTIVE',
    noModule: 'ACTIVE',
    suspended: 'SUSPENDED',
    expired: 'EXPIRED',
    archived: 'ARCHIVED',
  };
  const NOT_OPERATING = ['suspended', 'expired', 'archived'];

  const ctx = (tenantId?: string): JobContext => ({ asOf: today, asOfFixed: false, trigger: 'SCHEDULE', tenantId });
  const at = (day: string, hhmm = '11:30') => new Date(`${day}T${hhmm}:00+05:30`);
  const sample = (o: Org, day: string, n = 0) => h.owner.$executeRaw`
    INSERT INTO location_samples (tenant_id, user_id, recorded_at, recorded_on, lat, lng)
    VALUES (${o.tenantId}::uuid, ${o.userId}::uuid, ${new Date(at(day).getTime() + n * 600_000)}, ${day}::date,
            ${LAT + n * 0.01}, ${LNG})`;
  const samples = async (o: Org) =>
    (
      await h.owner.$queryRaw<{ d: string }[]>`
        SELECT recorded_on::text AS d FROM location_samples WHERE tenant_id = ${o.tenantId}::uuid ORDER BY recorded_at`
    ).map((r) => r.d);
  const summary = (o: Org, day: string, data: object = {}) =>
    h.owner.locationDailySummary.create({
      data: { tenantId: o.tenantId, userId: o.userId, date: new Date(`${day}T00:00:00Z`), samples: 9, ...data },
    });
  const summaries = async (o: Org) =>
    Object.fromEntries(
      (await h.owner.locationDailySummary.findMany({ where: { tenantId: o.tenantId }, orderBy: { date: 'asc' } })).map(
        (s) => [s.date.toISOString().slice(0, 10), { samples: s.samples, km: Number(s.distanceKm) }],
      ),
    );
  const file = async (o: Org, over: object) => {
    const id = randomUUID();
    await h.owner.fileMetadata.create({
      data: {
        id,
        tenantId: o.tenantId,
        purpose: 'VISIT_PHOTO',
        storageKey: `${o.tenantId}/test/${id}`,
        status: 'READY',
        ...over,
      } as never,
    });
    return id;
  };
  const request = async (o: Org, days: number) => {
    const id = randomUUID();
    await h.owner.clientRequest.create({
      data: {
        id,
        tenantId: o.tenantId,
        userId: o.userId,
        kind: 'TASK_COMMENT',
        clientId: id,
        recordId: id,
        contentHash: 'x',
        createdAt: new Date(Date.now() - days * DAY),
      },
    });
    return id;
  };

  beforeAll(async () => {
    h = await createHarness();
    for (const name of Object.keys(STATUS)) {
      const t = await seedTestTenant(h, `R${name.slice(0, 2).toUpperCase()}`);
      const { id: userId } = await h.owner.user.findFirstOrThrow({
        where: { tenantId: t.tenantId, mobile: '9876543211' },
      });
      orgs[name] = { tenantId: t.tenantId, userId, day: '' };
    }
    const { tenantId } = orgs.noModule!;
    await h.owner.tenantEntitlementOverride.create({
      data: { tenantId, featureKey: 'gps_tracking', enabled: false, reason: 'test' } as never,
    });
    await h.owner.tenant.update({ where: { id: tenantId }, data: { entitlementVersion: { increment: 1 } } });
    for (const name of NOT_OPERATING)
      await h.owner.tenant.update({ where: { id: orgs[name]!.tenantId }, data: { status: STATUS[name] } });
  }, 180_000);
  afterAll(async () => h?.close());

  it('positions: past the period they go in every organization, the rest stays, and no summary is lost', async () => {
    const past = addDays(today, -91);
    const last = addDays(today, -90);
    const yesterday = addDays(today, -1);
    const [older, gone, dirty] = [addDays(today, -120), addDays(today, -110), addDays(today, -100)];
    for (const o of Object.values(orgs)) {
      // 120: its summary is right. 100: a late point came after its summary (made from the 1 position there was; a
      // summary that counts more positions than are left has lost some to retention and stays, B3c M1). 91: never
      // summarized.
      await sample(o, older);
      await summary(o, older);
      await sample(o, dirty);
      // computed a moment after that position was received (this clock and the database's are not the same)
      await summary(o, dirty, { samples: 1, computedAt: new Date(Date.now() + 1000) });
      await sample(o, dirty, 1);
      // 110: marked, but its positions have gone already
      await summary(o, gone);
      for (const d of [dirty, gone])
        await h.owner.locationSummaryDirty.create({
          data: { tenantId: o.tenantId, userId: o.userId, date: new Date(`${d}T00:00:00Z`) },
        });
      await sample(o, past);
      await sample(o, last);
      await sample(o, yesterday);
      await summary(o, addDays(today, -500));
      await h.owner.geofenceEvent.deleteMany({ where: { tenantId: o.tenantId } });
    }
    const r = await h.app.get(TrackingMaintenanceJob).run(ctx());
    expect(r).toMatchObject({ failed: 0 });
    for (const [name, o] of Object.entries(orgs)) {
      expect(await samples(o), name).toEqual([last, yesterday]);
      const s = await summaries(o);
      expect(s[older], name).toEqual({ samples: 9, km: 0 });
      if (name !== 'active') expect(s[gone], name).toEqual({ samples: 9, km: 0 });
      expect(s[dirty], name).toMatchObject({ samples: 2 });
      expect(s[dirty]!.km, name).toBeGreaterThan(1);
      expect(s[past], name).toMatchObject({ samples: 1 });
      expect(s[addDays(today, -500)], name).toBeUndefined();
      // work: the summary of yesterday only where the organization operates and has the module
      expect(s[yesterday] !== undefined, name).toBe(name === 'active');
      expect(await h.owner.locationSummaryDirty.count({ where: { tenantId: o.tenantId } }), name).toBe(0);
    }
    // the organization comes back: nothing is calculated again from positions that are gone
    const back = orgs.suspended!;
    const before = await summaries(back);
    await h.owner.tenant.update({ where: { id: back.tenantId }, data: { status: 'ACTIVE' } });
    try {
      await h.app.get(TrackingMaintenanceJob).run(ctx(back.tenantId));
      expect(await summaries(back)).toEqual({ ...before, [yesterday]: { samples: 1, km: 0 } });
      expect(await samples(back)).toEqual([last, yesterday]);
    } finally {
      await h.owner.tenant.update({ where: { id: back.tenantId }, data: { status: 'SUSPENDED' } });
    }
  });

  it('files, exports and remembered client ids: the same; a file without a record only where people can still attach it', async () => {
    const made: Record<string, Record<string, string>> = {};
    const ago = (days: number) => new Date(Date.now() - days * DAY);
    for (const [name, o] of Object.entries(orgs)) {
      const exported = async (days: number) => {
        const fileId = await file(o, { purpose: 'EXPORT', retainUntil: ago(days), createdAt: ago(9) });
        const { id } = await h.owner.exportJob.create({
          data: {
            tenantId: o.tenantId,
            kind: 'TEST',
            format: 'CSV',
            status: 'READY',
            createdBy: o.userId,
            fileId,
            expiresAt: ago(days),
          } as never,
        });
        return [fileId, id] as const;
      };
      const [oldFile, oldJob] = await exported(1);
      const [newFile, newJob] = await exported(-1);
      made[name] = {
        oldFile,
        oldJob,
        newFile,
        newJob,
        deleted: await file(o, { deletedAt: ago(1), status: 'DELETED', parentType: 'visit', parentId: randomUUID() }),
        kept: await file(o, { parentType: 'visit', parentId: randomUUID(), createdAt: ago(300) }),
        orphan: await file(o, { createdAt: ago(30) }),
        oldId: await request(o, 731),
        newId: await request(o, 700),
      };
    }
    const r = await h.app.get(FilesMaintenanceJob).run(ctx());
    expect(r).toMatchObject({ failed: 0 });
    for (const [name, o] of Object.entries(orgs)) {
      const m = made[name]!;
      const files = await h.owner.fileMetadata.findMany({ where: { tenantId: o.tenantId, purgedAt: { not: null } } });
      const purged = files.map((f) => f.id);
      const operates = !NOT_OPERATING.includes(name);
      expect(purged.sort(), name).toEqual([m.oldFile, m.deleted, ...(operates ? [m.orphan] : [])].sort());
      const jobs = await h.owner.exportJob.findMany({ where: { tenantId: o.tenantId } });
      expect(Object.fromEntries(jobs.map((j) => [j.id, j.status])), name).toEqual({
        [m.oldJob!]: 'EXPIRED',
        [m.newJob!]: 'READY',
      });
      const ids = await h.owner.clientRequest.findMany({ where: { tenantId: o.tenantId } });
      expect(
        ids.map((x) => x.id),
        name,
      ).toEqual([m.newId]);
    }
  });

  it('back after a suspension: a file waits for its record again for the whole time', async () => {
    const { tenantId } = orgs.active!;
    const o = orgs.active!;
    const clean = () => h.app.get(FilesMaintenanceJob).runTenant(tenantId, { only: ['orphans'] });
    const status = (fromStatus: TenantStatus | null, toStatus: TenantStatus, days: number) =>
      h.owner.tenantStatusHistory.create({
        data: {
          tenantId,
          fromStatus,
          toStatus,
          action: 'test',
          actorType: 'SYSTEM',
          createdAt: new Date(Date.now() - days * DAY),
        },
      });
    await h.owner.tenantStatusHistory.deleteMany({ where: { tenantId } });
    await file(o, { createdAt: new Date(Date.now() - 30 * DAY) });
    await status('TRIAL', 'ACTIVE', 1);
    const back = await status('SUSPENDED', 'ACTIVE', 6);
    expect(await clean()).toEqual({ filesOrphaned: 0 });
    await h.owner.tenantStatusHistory.update({
      where: { id: back.id },
      data: { createdAt: new Date(Date.now() - 8 * DAY) },
    });
    expect(await clean()).toEqual({ filesOrphaned: 1 });
  });

  it('stored answers of idempotency keys go when they are no longer valid', async () => {
    const add = async (o: Org, hours: number) => {
      const key = randomUUID();
      await h.owner.idempotencyRecord.create({
        data: {
          tenantId: o.tenantId,
          userId: o.userId,
          key,
          method: 'POST',
          path: '/x',
          requestHash: 'x',
          status: 'COMPLETED',
          responseBody: { mobile: '9800000000' },
          expiresAt: new Date(Date.now() + hours * 3_600_000),
        },
      });
      return key;
    };
    const kept: Record<string, string> = {};
    for (const [name, o] of Object.entries(orgs)) {
      await h.owner.idempotencyRecord.deleteMany({ where: { tenantId: o.tenantId } });
      await add(o, -1);
      await add(o, -5000);
      kept[name] = await add(o, 1);
    }
    expect(await h.app.get(FilesMaintenanceJob).run(ctx())).toMatchObject({ failed: 0 });
    for (const [name, o] of Object.entries(orgs)) {
      const left = await h.owner.idempotencyRecord.findMany({ where: { tenantId: o.tenantId } });
      expect(
        left.map((r) => r.key),
        name,
      ).toEqual([kept[name]]);
    }
  });

  it('the last position of a person: gone with the positions, or when the person has left', async () => {
    const latest = (o: Org, userId: string, recordedAt: Date) =>
      h.owner.locationLatest.create({ data: { tenantId: o.tenantId, userId, recordedAt, lat: LAT, lng: LNG } });
    const people: Record<string, Record<string, string>> = {};
    for (const [name, o] of Object.entries(orgs)) {
      await h.owner.locationLatest.deleteMany({ where: { tenantId: o.tenantId } });
      const person = async (status: 'ACTIVE' | 'INACTIVE' | 'EXITED', recordedAt: Date) => {
        const mobile = `97${String(Math.floor(Math.random() * 1e8)).padStart(8, '0')}`;
        const u = await h.owner.user.create({
          data: { tenantId: o.tenantId, name: status, employeeCode: `L-${mobile}`, mobile, status },
        });
        await latest(o, u.id, recordedAt);
        return u.id;
      };
      people[name] = {
        old: await person('ACTIVE', at(addDays(today, -91))),
        recent: await person('ACTIVE', at(addDays(today, -90))),
        paused: await person('INACTIVE', at(addDays(today, -2))),
        left: await person('EXITED', at(addDays(today, -2))),
      };
    }
    expect(await h.app.get(TrackingMaintenanceJob).run(ctx())).toMatchObject({ failed: 0 });
    for (const [name, o] of Object.entries(orgs)) {
      const rows = await h.owner.locationLatest.findMany({ where: { tenantId: o.tenantId } });
      expect(rows.map((r) => r.userId).sort(), name).toEqual([people[name]!.recent, people[name]!.paused].sort());
    }
    // whatever the code asks for, the last position of somebody who works here cannot be deleted before
    const o = orgs.active!;
    const n = await h.app
      .get(PrismaService)
      .withTenant(o.tenantId, (tx) => tx.locationLatest.deleteMany({ where: { userId: people.active!.paused } }));
    expect(n.count).toBe(0);
  });

  it('work for people: no step for an organization that does not operate', async () => {
    // B3d: the KPI facts job has a retention step, so it visits every organization; none of its work steps may run
    const steps = Reflect.get(h.app.get(InsightsFactsJob), 'steps') as TenantStep[];
    const ran: string[] = [];
    const record = (key: string) => () => (ran.push(key), Promise.resolve({}));
    const spies = steps.map((s) =>
      s.runChunked
        ? vi.spyOn(s, 'runChunked').mockImplementation(record(s.key))
        : vi.spyOn(s, 'run').mockImplementation(record(s.key)),
    );
    try {
      for (const name of NOT_OPERATING) {
        const c = ctx(orgs[name]!.tenantId);
        for (const job of [FieldMaintenanceJob, LeaveAccrualJob])
          expect(await h.app.get(job).run(c), `${name} ${job.name}`).toMatchObject({ organizations: 0, attempted: 0 });
        ran.length = 0;
        expect(await h.app.get(InsightsFactsJob).run(c), `${name} InsightsFactsJob`).toMatchObject({
          attempted: 1,
          failed: 0,
        });
        // B3d security review S2: the backfill too, so the node sums of the months retention deletes can be made
        expect(ran.sort(), `${name} InsightsFactsJob steps`).toEqual(['backfill', 'retention']);
      }
      // and an organization that operates gets every step
      ran.length = 0;
      await h.app.get(InsightsFactsJob).run({ ...ctx(orgs.active!.tenantId), trigger: 'MANUAL' });
      expect(ran.sort()).toEqual([
        'backfill',
        'gaps',
        'marks',
        'partitions',
        'period',
        'retention',
        'rollover',
        'shortfall',
        'today',
      ]);
    } finally {
      for (const s of spies) s.mockRestore();
    }
    expect(await h.app.get(LeaveAccrualJob).run(ctx(orgs.active!.tenantId))).toMatchObject({ organizations: 1 });
  });

  it('road lines: gone with the raw positions of their day and after 28 days, in every organization', async () => {
    const [past, last] = [addDays(today, -91), addDays(today, -90)];
    // keys and switch are there: otherwise every line goes at once, and this shows nothing
    const keys = vi.spyOn(h.app.get(MapSettingsService), 'effectiveFor');
    keys.mockResolvedValue({ roadsEnabled: true, roadsKey: 'r', webKey: 'w', dailyLimit: 0, problem: null } as never);
    try {
      for (const o of Object.values(orgs)) {
        const line = (day: string, ageDays: number) =>
          h.owner.roadPath.create({
            data: {
              tenantId: o.tenantId,
              userId: o.userId,
              date: new Date(`${day}T00:00:00Z`),
              status: 'READY',
              inputHash: 'h',
              computedAt: new Date(Date.now() - ageDays * DAY),
            },
          });
        await line(past, 1);
        await line(last, 1);
        await line(addDays(today, -40), 29);
        await line(addDays(today, -39), 27);
      }
      expect(await h.app.get(RoadsMaintenanceJob).run(ctx())).toMatchObject({ failed: 0 });
      for (const [name, o] of Object.entries(orgs)) {
        const left = await h.owner.roadPath.findMany({ where: { tenantId: o.tenantId }, orderBy: { date: 'asc' } });
        expect(
          left.map((x) => x.date.toISOString().slice(0, 10)),
          name,
        ).toEqual([last, addDays(today, -39)]);
      }
    } finally {
      keys.mockRestore();
    }
  });

  /**
   * Every step of every job of this kind, as registered in the application. A step that deletes by the day it is given
   * belongs to `retention`: only then does it run for every organization, and never with a day that has not begun for the
   * organization (P11-B218 (6)). What the work steps may remove does not go by that day: marks of work that is done,
   * a road line or a summary that is made anew, and `orphans` (files of no record, by the clock).
   */
  const GROUPS: Record<string, { retention: string[]; work: string[] }> = {
    FieldMaintenanceJob: {
      retention: [],
      work: [
        'autoCheckout',
        'dayClose',
        'dayCloseCatchUp',
        'filesPending',
        'noCheckIn',
        'offlineAlerts',
        'pushReceipts',
        'slaTimers',
        'taskOverdue',
      ],
    },
    FilesMaintenanceJob: {
      retention: ['clientRequests', 'exports', 'idempotencyKeys', 'parts', 'purge', 'saved_views'],
      work: ['orphans'],
    },
    // B3d: the KPI facts' retention runs for every organization, and (security review S2) the backfill it waits for
    InsightsFactsJob: {
      retention: ['backfill', 'retention'],
      work: ['gaps', 'marks', 'partitions', 'period', 'rollover', 'shortfall', 'today'],
    },
    LeaveAccrualJob: { retention: [], work: ['accrual'] },
    RoadsMaintenanceJob: { retention: ['roadPathsPurge'], work: ['roadPaths'] },
    TrackingMaintenanceJob: { retention: ['handoverConflicts', 'retention'], work: ['partitions', 'summaries'] },
  };
  const stepJobs = () =>
    h.app.get<ScheduledJob[]>(SCHEDULED_JOBS).filter((j): j is TenantStepsJob => j instanceof TenantStepsJob);

  it('every registered step belongs to one of the two groups', () => {
    const found = stepJobs().map((job) => {
      const retention = job.retentionKeys().sort();
      const work = job.stepKeys().filter((k) => !retention.includes(k));
      return [job.constructor.name, { retention, work: work.sort() }];
    });
    expect(Object.fromEntries(found)).toEqual(GROUPS);
    expect(() =>
      h.app.get(FilesMaintenanceJob).addStep({ key: 'x', order: 1, retention: true, modules: ['reports'] }),
    ).toThrow(/module/);
  });

  it('a day that has not begun for the organization: every retention step gets its today, the work the day given', async () => {
    const got: Record<string, Record<string, string>> = {};
    const spies = stepJobs().flatMap((job) =>
      (job as unknown as { steps: TenantStep[] }).steps.map((s) => {
        const note = (day: string) => {
          (got[job.constructor.name] ??= {})[s.key] = day;
          return Promise.resolve({});
        };
        return s.runChunked
          ? vi.spyOn(s, 'runChunked').mockImplementation((_i, _t, day) => note(day))
          : vi.spyOn(s as Required<TenantStep>, 'run').mockImplementation((_x, _t, day) => note(day));
      }),
    );
    try {
      const now = at(today);
      for (const [given, retention] of [
        [addDays(today, 1), today],
        [addDays(today, -1), addDays(today, -1)],
      ] as const) {
        for (const job of stepJobs()) await job.runTenant(orgs.active!.tenantId, { day: given, now });
        for (const [name, g] of Object.entries(GROUPS))
          expect(got[name], `${name} by hand for ${given}`).toEqual(
            Object.fromEntries([...g.retention.map((x) => [x, retention]), ...g.work.map((x) => [x, given])]),
          );
      }
    } finally {
      for (const x of spies) x.mockRestore();
    }
  });
});
