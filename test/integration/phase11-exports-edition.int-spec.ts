import { randomUUID } from 'node:crypto';
import { mkdtemp, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, vi } from 'vitest';
import { parseCsv } from '../../src/common/export/csv-parse.js';
import { FileStorageAdapter } from '../../src/files/storage.adapter.js';
import { ExportRunner } from '../../src/insights/exports/export-runner.js';
import { ReportsService } from '../../src/insights/reports/reports.service.js';
import { D } from '../fixtures/figure-org.js';
import { rptFix } from '../fixtures/rpt-fix.js';
import { createHarness, describeDb, type Harness, type WebSession } from '../support/harness.js';

/** The closed week: no record of KPI-FIX or RPT-FIX lies in it. */
const OLD = { from: '2026-11-23', to: '2026-11-29' };
const DAYS = ['2026-11-23', '2026-11-24'];
const PEOPLE = ['Ed1', 'Ed2', 'Ed3'];
/** Every measure of a day, so that a missing one is missing on purpose. */
const ZERO = {
  workingDay: 1,
  attendedDays: 1,
  halfDays: 0,
  absentDays: 0,
  leaveDays: 0,
  lateDays: 0,
  earlyExitDays: 0,
  lateMinutes: 0,
  workedMinutes: 0,
  workedOffDays: 0,
  tasksDue: 0,
  tasksClosed: 0,
  tasksOnTime: 0,
  distanceKm: 0,
  expectedMinutes: 0,
  trackedMinutes: 0,
};

/**
 * A report file is of one edition (P11-B172): a week closed (or opened again) while the file is made, between two of its
 * batches, makes the whole file again, from its first row; the 12 hours of a report that is being prepared still end it,
 * and no part of an attempt that was given up stays in the storage or in the spool.
 */
describeDb('Phase 11 B7b — a week closed while a report file is made', () => {
  let h: Harness;
  let org: Awaited<ReturnType<typeof rptFix>>;
  let admin: WebSession;
  let spool: string;
  const runner = () => h.app.get(ExportRunner);

  beforeAll(async () => {
    spool = await mkdtemp(path.join(tmpdir(), 'beatplan-export-edition-'));
    h = await createHarness({ EXPORT_WORKERS: '0', EXPORT_SPOOL_DIR: spool });
    org = await rptFix(h, 'RVE');
    await org.node('Ed', 'Root');
    // the node was there when the week was closed: one made later has no closed figures (§2.7)
    await h.owner.hierarchyNode.update({ where: { id: org.n.Ed }, data: { createdAt: D('2026-11-01') } });
    for (const p of PEOPLE) await org.person(p, 'Ed');
    for (const p of PEOPLE)
      for (const day of DAYS) {
        // closed with 3 visits, 5 today
        await org.fact(p, 'Ed', day, { ...ZERO, completedVisits: 3 }, 'CLOSED');
        await org.fact(p, 'Ed', day, { ...ZERO, completedVisits: 5 });
      }
    admin = await org.start();
  }, 240_000);
  afterEach(() => {
    vi.restoreAllMocks();
  });
  afterAll(async () => {
    await h.close();
  });

  const week = (status: 'OPEN' | 'CLOSED') =>
    h.owner.planningPeriod.upsert({
      where: { tenantId_kind_startDate: { tenantId: org.tenantId, kind: 'WEEK', startDate: D(OLD.from) } },
      create: {
        tenantId: org.tenantId,
        kind: 'WEEK',
        startDate: D(OLD.from),
        endDate: D(OLD.to),
        status,
        closedAt: status === 'CLOSED' ? new Date('2026-11-30T03:00:00Z') : null,
      },
      update: { status, closedAt: status === 'CLOSED' ? new Date('2026-11-30T03:00:00Z') : null },
    });

  /**
   * Two rows a batch, and after the batches named in `flips` the week is closed or opened again: in a connection of its
   * own, while the batch's read-only transaction is still open.
   */
  const batches = (flips: Map<number, 'OPEN' | 'CLOSED'>) => {
    const reports = h.app.get(ReportsService);
    const batch = reports.batch.bind(reports);
    let calls = 0;
    vi.spyOn(reports, 'batch').mockImplementation(async (tx, report, o) => {
      const b = await batch(tx, report, { ...o, limit: 2 });
      const flip = flips.get(++calls);
      if (flip) await week(flip);
      return b;
    });
    return () => calls;
  };
  /** Objects written to the storage */
  const uploads = () => {
    const st = h.app.get(FileStorageAdapter);
    const put = st.putFile.bind(st);
    const keys: string[] = [];
    vi.spyOn(st, 'putFile').mockImplementation(async (k, file, mime) => {
      keys.push(k);
      return put(k, file, mime);
    });
    return keys;
  };
  const ask = async (period: { from: string; to: string } = OLD) => {
    const r = await h
      .http()
      .post('/api/v1/reports/exports')
      .set({ ...admin.headers, 'Idempotency-Key': randomUUID() })
      .send({
        source: { report: 'RPT-05' },
        filters: { period, nodeId: org.n.Ed },
        columns: ['day', 'person', 'done'],
        format: 'CSV',
        locale: 'en',
      });
    expect(r.status, JSON.stringify(r.body)).toBe(202);
    return r.body.data.id as string;
  };
  /** Runs the queue until the job has ended (a job that waits for its report is due again at once here) */
  const settle = async (id: string) => {
    for (let i = 0; i < 10; i++) {
      await runner().drain();
      const j = await h.owner.exportJob.findUniqueOrThrow({ where: { id } });
      if (!['QUEUED', 'RUNNING'].includes(j.status)) return j;
      // the clock of the tests stands still: the wait is over
      await h.owner.exportJob.updateMany({ where: { id, status: 'QUEUED' }, data: { notBefore: null } });
    }
    const j = await h.owner.exportJob.findUniqueOrThrow({ where: { id } });
    throw new Error(`the job did not end: ${JSON.stringify({ ...j, sizeBytes: null, definition: null })}`);
  };
  const done = async (id: string) => {
    const link = (
      await h
        .http()
        .post(`/api/v1/reports/exports/${id}/download`)
        .set({ ...admin.headers, 'Idempotency-Key': randomUUID() })
        .expect(200)
    ).body.data.url as string;
    const r = await h
      .http()
      .get(new URL(link, 'http://x').pathname)
      .buffer(true)
      .parse((res, cb) => {
        const parts: Buffer[] = [];
        res.on('data', (c: Buffer) => parts.push(c));
        res.on('end', () => cb(null, Buffer.concat(parts)));
      })
      .expect(200);
    const t = parseCsv((r.body as Buffer).toString('utf8').replace(/^\ufeff/, ''), {
      maxRows: 100,
      lowercaseHeader: false,
    });
    const i = t.header.indexOf('Visits done');
    return t.rows.map((x) => x[i]);
  };
  const objects = async (id: string) =>
    h.owner.fileMetadata.findMany({ where: { parentId: id }, select: { storageKey: true, status: true } });

  it('a week closed between two batches: one complete file, all of it closed, one object', async () => {
    await week('OPEN');
    const calls = batches(new Map([[1, 'CLOSED']]));
    const keys = uploads();
    const id = await ask();
    const j = await settle(id);
    expect(j).toMatchObject({ status: 'READY', reason: null, rowCount: 6, attempt: 2 });
    // the first attempt read one batch and gave up; the second read all three
    expect(calls()).toBe(4);
    expect(await done(id)).toEqual(['3', '3', '3', '3', '3', '3']);
    expect(keys).toHaveLength(1);
    expect(await objects(id)).toEqual([{ storageKey: keys[0], status: 'READY' }]);
    expect(await h.app.get(FileStorageAdapter).head(keys[0]!)).not.toBeNull();
    expect(await readdir(spool)).toEqual([]);
  });

  it('opened and closed again during the rebuilds: it ends, with the edition of the last attempt', async () => {
    await week('OPEN');
    const calls = batches(
      new Map<number, 'OPEN' | 'CLOSED'>([
        [1, 'CLOSED'],
        [2, 'OPEN'],
        [3, 'CLOSED'],
      ]),
    );
    const keys = uploads();
    const id = await ask();
    const first = Date.now();
    const j = await settle(id);
    expect(j).toMatchObject({ status: 'READY', reason: null, rowCount: 6, attempt: 4 });
    expect(calls()).toBe(6);
    expect(await done(id)).toEqual(['3', '3', '3', '3', '3', '3']);
    // the waiting began with the first rebuild and was not started again by the later ones
    expect(j.buildingSince!.getTime()).toBeLessThanOrEqual(first);
    expect(keys).toHaveLength(1);
    expect(await objects(id)).toHaveLength(1);
    expect(await readdir(spool)).toEqual([]);
  });

  it('a file of four weeks: a week inside it closed between two batches makes it again too', async () => {
    await week('OPEN');
    const calls = batches(new Map([[1, 'CLOSED']]));
    const keys = uploads();
    const id = await ask({ from: '2026-11-16', to: '2026-12-13' });
    const j = await settle(id);
    expect(j).toMatchObject({ status: 'READY', reason: null, attempt: 2 });
    // the first attempt stopped after its first batch
    expect(calls()).toBeGreaterThan(1);
    expect(keys).toHaveLength(1);
    expect(await readdir(spool)).toEqual([]);
  });

  it('the 12 hours of waiting still end it, and nothing of it stays', async () => {
    await week('OPEN');
    const keys = uploads();
    const id = await ask();
    // it has waited for its report since yesterday
    await h.owner.exportJob.update({
      where: { id },
      data: { buildingSince: new Date(Date.now() - 13 * 3_600_000) },
    });
    batches(new Map([[1, 'CLOSED']]));
    const j = await settle(id);
    expect(j).toMatchObject({ status: 'FAILED', reason: 'REPORT_BUILDING', fileId: null });
    expect(keys).toEqual([]);
    expect(await objects(id)).toEqual([]);
    expect(await readdir(spool)).toEqual([]);
  });
});
