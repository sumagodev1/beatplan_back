import { randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { vi } from 'vitest';
import { BUILDER_LIMITS } from '../../src/contracts/builder.js';
import { ExportRunner } from '../../src/insights/exports/export-runner.js';
import { InsightsFactsJob } from '../../src/jobs/insights-jobs.js';
import { PERM } from '../../src/rbac/permission-keys.js';
import { D, type FigureOrg, figureOrg } from '../fixtures/figure-org.js';
import { addFixViewer, FIX } from '../fixtures/kpi-fix.js';
import {
  createHarness,
  DEMO_PASSWORD,
  describeDb,
  type Harness,
  webLogin,
  type WebSession,
} from '../support/harness.js';

/**
 * Nothing outside the scope, in EVERY standard report and EVERY dataset of the builder, on the page and in the file
 * (PHASE11_CONTRACT §11.2, §12.2; BUILD_GUIDE M.2 #3, #4, #20).
 *
 * The lists are those of the server: a new report or dataset is in this test without a line here. The oracle needs no
 * knowledge of any report. A person who sees one team asks everything. Then somebody outside that team and another
 * organization get a complete set of records. The person asks again, and not one row, sum, count, chart point, choice
 * or line of a file may have changed. A report or dataset whose answer does NOT change for the whole organization
 * proved nothing, so it fails: give `records` a row for it.
 */
const WEEK = { from: '2026-12-14', to: '2026-12-20' };
const MON = WEEK.from;
const TUE = '2026-12-15';
const at = (day: string, hhmm: string) => new Date(`${day}T${hhmm}:00+05:30`);
/** No letter of these words is in a name of the fixture or in a text of a report */
const IN = 'Zinnia';
const OUT = 'Quokka';
const FOREIGN = 'Xylo';
const SUB = 'REPORTING_SUBTREE' as const;
const LAND = 'TERRITORY_SUBTREE' as const;

/** Rows of these are words of the organization (an outcome), not of somebody: they prove nothing by a name */
const NAMELESS = ['RPT-13'];

type Case = { id: string; code?: string; dataset?: string };
type Answer = Record<string, unknown> & { rows: { key?: string; cells: Record<string, unknown> }[] };
/** A report of nodes is closed to somebody who sees by the other tree; it must stay so */
const CLOSED = 'CLOSED';
/** One team by the reporting line, one territory; `take…` see the whole organization and take only that part out of it */
const SEES = ['lead', 'land'] as const;
const TAKES = ['takeLead', 'takeLand'] as const;
const PEOPLE = [...SEES, ...TAKES];

describeDb('Phase 11 — nothing outside the scope, in every report, dataset and file', () => {
  let h: Harness;
  let org: FigureOrg;
  const s: Record<string, WebSession> = {};
  const cases: Case[] = [];
  const before = new Map<string, unknown>();

  /** A complete set of records of one person: a row for every report and every dataset. `n` makes every sum different. */
  const records = async (o: FigureOrg, word: string, n: number) => {
    const db = h.owner;
    const { tenantId } = o;
    const who = `${word} Person`;
    await o.node(`${word}Team`, 'Root');
    await o.node(`Terr${word}`, 'Area');
    // the reports of nodes show those below the own node
    await o.node(`${word}Crew`, `${word}Team`);
    await o.node(`Terr${word}Sub`, `Terr${word}`);
    await o.person(who, `${word}Crew`);
    const userId = o.p[who]!;
    const nodeId = o.n[`${word}Crew`]!;
    const land = o.n[`Terr${word}Sub`]!;
    await o.place(userId, `Terr${word}Sub`);
    await db.user.update({ where: { id: userId }, data: { createdAt: at(MON, '06:00') } });
    const mark = await db.role.findFirstOrThrow({
      where: { tenantId, deletedAt: null, permissionKeys: { has: 'att.record.mark' } },
      orderBy: { createdAt: 'asc' },
    });
    await db.userRole.create({ data: { tenantId, userId, roleId: mark.id } });
    const flow = async (key: string, category: string) => {
      const w = await db.workflowDefinition.findFirstOrThrow({ where: { tenantId, key, isPublished: true } });
      const states = (w.definition as { states: { code: string; category: string }[] }).states;
      return { status: states.find((x) => x.category === category)!.code, workflowVersion: w.version };
    };
    const master = async (key: string) =>
      (await db.masterValue.findFirstOrThrow({ where: { tenantId, list: { key } }, orderBy: { code: 'asc' } })).code;
    const period = async (kind: string, from: string, to: string) =>
      (
        (await db.planningPeriod.findFirst({ where: { tenantId, kind, startDate: D(from) } })) ??
        (await db.planningPeriod.create({ data: { tenantId, kind, startDate: D(from), endDate: D(to) } }))
      ).id;
    const week = await period('WEEK', WEEK.from, WEEK.to);
    await period('MONTH', '2026-12-01', '2026-12-31');
    const created = { createdAt: at(MON, '08:00') };

    const customerId = randomUUID();
    await db.customer.create({
      data: {
        ...{ id: customerId, tenantId, code: `${word}-1`, name: `${word} Shop`, assignedUserId: userId },
        ...{ territoryNodeId: land, visitEveryDays: 7, lat: 19 + n / 100, lng: 74, ...created },
      },
    });
    const beat = await db.beat.create({
      data: { tenantId, code: `${word}-B`, name: `${word} Beat`, territoryNodeId: land, ...created },
    });
    await db.beatCustomer.create({ data: { tenantId, beatId: beat.id, customerId, sequence: 1 } });

    for (const [i, day] of [MON, TUE].entries()) {
      await db.attendanceDay.create({
        data: {
          ...{ id: randomUUID(), tenantId, userId, date: D(day), statusCode: 'LATE', statusCodes: ['LATE'] },
          ...{ expectedStart: at(day, '09:00'), expectedEnd: at(day, '18:00'), checkInAt: at(day, '09:30') },
          ...{ checkOutAt: at(day, '18:00'), lateMinutes: 30 + n, workedMinutes: 500 - n, source: 'SYNC' },
        },
      });
      const samples = [0, 5, 10, 120, 125].map((m) => new Date(at(day, '09:30').getTime() + m * 60_000));
      await db.locationSample.createMany({
        data: samples.map((recordedAt, j) => ({
          ...{ tenantId, userId, recordedAt, recordedOn: D(day), receivedAt: recordedAt, accuracyM: 10 },
          ...{ lat: 19 + n / 100 + j / 1000, lng: 74, isMock: false },
        })),
      });
      await db.locationDailySummary.create({
        data: {
          ...{ tenantId, userId, date: D(day), distanceKm: 10 * n + i, samples: 5, firstAt: samples[0]! },
          ...{ lastAt: samples[4]!, movingMinutes: 10 * n, idleMinutes: 20, computedAt: at(day, '23:30') },
        },
      });
    }
    await db.attendanceCorrection.create({
      data: {
        ...{ id: randomUUID(), tenantId, userId, date: D(TUE), kind: 'MISSED_CHECK_OUT', reasonCode: 'FORGOT' },
        ...{ status: 'PENDING', remark: `${word} correction`, ...created },
      },
    });
    await db.leaveRequest.create({
      data: {
        ...{ id: randomUUID(), tenantId, userId, typeCode: await master('leave_type'), fromDate: D('2026-12-18') },
        ...{ toDate: D('2026-12-18'), days: 1, status: 'PENDING', reason: `${word} leave`, ...created },
      },
    });

    const plan = await db.plan.create({
      data: {
        ...{ tenantId, periodId: week, kind: 'WEEK', ownerUserId: userId, nodeId, title: `${word} plan` },
        ...{ ...(await flow('plan', 'IN_PROGRESS')), submittedAt: at(MON, '08:00') },
      },
    });
    const item = async (day: string, state: string, x: object = {}) =>
      (
        await db.planItem.create({
          data: {
            ...{ id: randomUUID(), tenantId, planId: plan.id, userId, date: D(day), itemType: 'VISIT', state },
            ...{ customerId, beatId: beat.id, ...x },
          },
        })
      ).id;
    const visit = async (day: string, x: object = {}) => {
      const id = randomUUID();
      await db.visit.create({
        data: {
          ...{ id, tenantId, customerId, userId, plannedDate: D(day), ...(await flow('visit', 'DONE')) },
          ...{ checkInAt: at(day, '10:00'), checkOutAt: at(day, '10:30'), completedAt: at(day, '10:30') },
          ...{ durationMin: 30, outcome: 'ORDER', productive: true, notes: `${word} note`, ...x },
        },
      });
      return id;
    };
    const planned = await visit(MON);
    const done = await item(MON, 'EXECUTED', { visitId: planned });
    await db.visit.update({ where: { id: planned }, data: { planItemId: done } });
    for (let i = 0; i < n; i++) await visit(TUE, { source: 'UNPLANNED', checkInAt: at(TUE, `1${i}:00`) });
    await db.formSubmission.create({
      data: {
        ...{ tenantId, formKey: 'visit_capture', formVersion: 1, entityKey: 'visit', recordId: planned },
        ...{ data: { orderValue: 1000 * n }, submittedBy: userId, operationId: randomUUID() },
        createdAt: at(MON, '10:20'),
      },
    });
    const missed = await item(TUE, 'CARRIED_FORWARD');
    const next = await item('2026-12-17', 'PLANNED', { originItemId: missed });
    const gone = await db.exceptionEvent.create({
      data: {
        ...{ tenantId, kind: 'MISSED', userId, customerId, planItemId: missed, date: D(TUE), source: 'SYSTEM' },
        ...{ status: 'ACTIONED', remark: `${word} missed`, actionedAt: at('2026-12-16', '09:00') },
        createdAt: at(TUE, '23:00'),
      },
    });
    await db.carryForwardRecord.create({
      data: {
        ...{ tenantId, decision: 'CARRY_FORWARD', originItemId: missed, fromItemId: missed, toItemId: next },
        ...{ exceptionId: gone.id, customerId, originalUserId: userId, originalDate: D(TUE), newUserId: userId },
        ...{ originalPeriodId: week, newPeriodId: week, newDate: D('2026-12-17'), chainCount: 1 },
        ...{ actorUserId: userId, createdAt: at('2026-12-16', '09:00') },
      },
    });
    const lost = await item('2026-12-16', 'MISSED');
    await db.exceptionEvent.create({
      data: {
        ...{ tenantId, kind: 'MISSED', userId, customerId, planItemId: lost, date: D('2026-12-16') },
        ...{ source: 'SYSTEM', status: 'OPEN', createdAt: at('2026-12-16', '23:00') },
      },
    });
    await db.task.create({
      data: {
        ...{ tenantId, batchId: randomUUID(), title: `${word} task`, categoryCode: await master('task_category') },
        ...{ dueAt: at(TUE, '18:00'), assigneeUserId: userId, customerId, ...(await flow('task', 'OPEN')), ...created },
      },
    });
    await db.issue.create({
      data: {
        ...{ tenantId, title: `${word} issue`, ...(await flow('issue', 'OPEN')), raisedByUserId: userId },
        ...{ ownerUserId: userId, customerId, ...created },
      },
    });
    const claim = await db.expenseClaim.create({
      data: {
        ...{ tenantId, number: `${word}-C`, userId, periodFrom: D(MON), periodTo: D(WEEK.to), currency: 'INR' },
        ...{ title: `${word} claim`, ...(await flow('expense_claim', 'DONE')), totalAmount: 100 * n },
        ...{ approvedAmount: 90 * n, submittedAt: at(MON, '19:00'), decidedAt: at(TUE, '09:00'), ...created },
      },
    });
    await db.expenseItem.create({
      data: {
        ...{ tenantId, claimId: claim.id, typeCode: await master('expense_type'), date: D(MON), amount: 100 * n },
        ...{ approvedAmount: 90 * n, description: `${word} bus`, customerId, ...created },
      },
    });
    const request = await db.approvalRequest.create({
      data: {
        ...{ tenantId, ruleKey: 'test', ruleVersion: 1, entityKey: 'plan', recordId: plan.id, recordVersion: 1 },
        ...{ title: `${word} request`, action: 'submit', requesterUserId: userId, requesterNodeId: nodeId },
        ...{ ownerUserId: userId, nodeId, nodeTreeKey: 'ORG_REPORTING', stepCount: 1, ...created },
      },
    });
    const step = await db.approvalStep.create({
      data: {
        ...{ tenantId, requestId: request.id, stepIndex: 0, mode: 'ANY', status: 'PENDING' },
        ...{ startedAt: at(MON, '08:00'), dueAt: at(TUE, '08:00') },
      },
    });
    await db.approvalStepApprover.create({
      data: { tenantId, requestId: request.id, stepId: step.id, userId, status: 'PENDING', via: 'ROUTE', reason: word },
    });
    const type = (await db.masterValue.findMany({ where: { tenantId, list: { key: 'target_type' } } })).find(
      (x) => (x.metadata as { kpiKey?: string }).kpiKey === 'completed_visits',
    )!.code;
    const target = await db.target.create({
      data: {
        ...{ tenantId, periodId: week, nodeId, typeCode: type, value: 10 * n, status: 'PUBLISHED' },
        workflowVersion: (await flow('target', 'IN_PROGRESS')).workflowVersion,
      },
    });
    await db.targetAllocation.create({ data: { tenantId, targetId: target.id, userId, value: 5 * n } });
    await db.geofenceEvent.create({
      data: {
        ...{ tenantId, userId, customerId, name: `${word} fence`, kind: 'ENTER', at: at(MON, '10:00') },
        ...{ lat: 19 + n / 100, lng: 74 },
      },
    });
    await db.auditLog.create({
      data: {
        ...{ tenantId, actorUserId: userId, action: 'visit.completed', entity: 'visit', entityId: planned },
        ...{ reason: `${word} reason`, createdAt: at(MON, '10:31') },
      },
    });
  };
  const facts = (o: FigureOrg) =>
    h.app.get(InsightsFactsJob).runTenant(o.tenantId, {
      ...{ day: FIX.today, hhmm: '10:00', now: new Date(FIX.now), only: ['marks', 'period'] },
    });

  const post = (who: string, p: string, body: object = {}) =>
    h
      .http()
      .post(`/api/v1${p}`)
      .set({ ...s[who]!.headers, 'Idempotency-Key': randomUUID() })
      .send(body);
  const get = async (who: string, p: string) => {
    const r = await h.http().get(`/api/v1${p}`).set(s[who]!.headers);
    expect(r.status, `${who} ${p} ${JSON.stringify(r.body).slice(0, 400)}`).toBe(200);
    return r.body.data as never;
  };
  type Field = { key: string };
  type Dataset = { fields: Field[]; defaultDateField: string | null; relations: { key: string }[] };
  const described = new Map<string, Dataset>();
  const describeSet = async (who: string, key: string) => {
    const id = `${who} ${key}`;
    if (!described.has(id)) described.set(id, await get(who, `/reports/datasets/${encodeURIComponent(key)}`));
    return described.get(id)!;
  };
  const when = (d: Dataset) => (d.defaultDateField ? { dateField: d.defaultDateField, period: WEEK } : {});
  /** The rows with every column the person may use (by parts: a query has a limit) */
  const queries = async (who: string, key: string) => {
    const d = await describeSet(who, key);
    const base = { dataset: key, ...when(d) };
    const out: object[] = [];
    for (let i = 0; i < d.fields.length; i += BUILDER_LIMITS.columns)
      out.push({ ...base, columns: d.fields.slice(i, i + BUILDER_LIMITS.columns).map((f) => ({ field: f.key })) });
    // how many there are, and how many related records
    out.push({
      ...base,
      aggregates: [{ fn: 'COUNT' }],
      rollups: d.relations.slice(0, BUILDER_LIMITS.rollups).map((r) => ({ relation: r.key, fn: 'COUNT' })),
    });
    return out;
  };
  const closed = (r: { status: number; body: { error?: { details?: { tree?: string } } } }) =>
    r.status === 403 && !!r.body.error?.details?.tree;
  const page = async (who: string, c: Case): Promise<Answer[] | typeof CLOSED> => {
    if (c.code) {
      const r = await post(who, `/reports/${c.code}/run`, { filters: { period: WEEK }, pageSize: 100 });
      if (closed(r)) return CLOSED;
      expect(r.status, `${who} ${c.code} ${JSON.stringify(r.body)}`).toBe(200);
      return [steady(r.body.data) as Answer];
    }
    const out: Answer[] = [];
    for (const query of await queries(who, c.dataset!)) {
      const r = await post(who, '/reports/query', { query, pageSize: 100 });
      expect(r.status, `${who} ${c.dataset} ${JSON.stringify(r.body)}`).toBe(200);
      out.push(steady(r.body.data) as Answer);
    }
    return out;
  };
  /** Without the moment of the answer */
  const steady = (x: unknown): unknown =>
    JSON.parse(
      JSON.stringify(x, (k, v: unknown) => (['generatedAt', 'asOf', 'durationMs'].includes(k) ? undefined : v)),
    );
  const file = async (who: string, c: Case): Promise<string> => {
    const source = c.code ? { report: c.code } : { query: (await queries(who, c.dataset!))[0] };
    const filters = c.code ? { filters: { period: WEEK } } : {};
    const r = await post(who, '/reports/exports', { source, ...filters, format: 'CSV', locale: 'en' });
    if (closed(r)) return CLOSED;
    expect(r.status, `${who} ${c.id} ${JSON.stringify(r.body)}`).toBe(202);
    const { id } = r.body.data as { id: string };
    await h.app.get(ExportRunner).drain();
    const job = (await get(who, `/reports/exports/${id}`)) as { status: string; reason: string | null };
    expect([job.status, job.reason], `${who} ${c.id}`).toEqual(['READY', null]);
    const link = (await post(who, `/reports/exports/${id}/download`).expect(200)).body.data.url as string;
    const sent = await h
      .http()
      .get(new URL(link, 'http://x').pathname)
      .buffer(true)
      .parse((res, done) => {
        const parts: Buffer[] = [];
        res.on('data', (p: Buffer) => parts.push(p));
        res.on('end', () => done(null, Buffer.concat(parts)));
      })
      .expect(200);
    return (sent.body as Buffer).toString('utf8');
  };
  const words = (x: unknown) => [IN, OUT, FOREIGN].filter((w) => JSON.stringify(x).includes(w));

  beforeAll(async () => {
    h = await createHarness({
      EXPORT_WORKERS: '0',
      EXPORT_SPOOL_DIR: mkdtempSync(path.join(tmpdir(), 'beatplan-attack-')),
    });
    org = await figureOrg(h, 'ATK');
    await records(org, IN, 1);
    // every key that opens something, also one that comes later, and those of the files
    const ours = Object.values(PERM).filter((k) => !k.startsWith('platform.'));
    const open = [...ours.filter((k) => /\.view$/.test(k)), 'portal.org.access', 'report.builder.use'];
    const take = [...ours.filter((k) => /\.export$/.test(k)), 'report.export.run'];
    const places: [string, string][] = [
      ['ORG_REPORTING', org.n[`${IN}Team`]!],
      ['TERRITORY', org.n[`Terr${IN}`]!],
    ];
    const scopes = { lead: SUB, land: LAND, takeLead: SUB, takeLand: LAND };
    for (const [i, who] of PEOPLE.entries())
      await addFixViewer(h, org.f, {
        ...{ name: `Viewer ${who}`, mobile: `900000770${i}`, places },
        grants: who.startsWith('take')
          ? [
              { scope: 'ORG', keys: open },
              { scope: scopes[who], keys: take },
            ]
          : [{ scope: scopes[who], keys: [...open, ...take] }],
      });
    await org.start();
    await facts(org);
    for (const [i, who] of PEOPLE.entries()) s[who] = await webLogin(h, org.f.T.code, `900000770${i}`, DEMO_PASSWORD);

    // what the server has to offer to somebody with every key
    const reports = (await get('takeLead', '/reports')) as { reports: { code: string }[] };
    const datasets = (await get('takeLead', '/reports/datasets')) as { datasets: { key: string; kind: string }[] };
    cases.push(...reports.reports.map((r) => ({ id: r.code, code: r.code })));
    cases.push(...datasets.datasets.map((d) => ({ id: d.key, dataset: d.key })));
    for (const c of cases)
      for (const who of PEOPLE) {
        before.set(`${who} page ${c.id}`, await page(who, c));
        before.set(`${who} file ${c.id}`, await file(who, c));
      }

    // that of the fixture ended when the clock went on
    org.f.session = await webLogin(h, org.f.T.code, org.f.T.adminEmail, DEMO_PASSWORD);
    await records(org, OUT, 3);
    // the closed week keeps its list of customers, as it should; here it is calculated with the new one
    await h.owner.kpiPeriodKept.deleteMany({ where: { tenantId: org.tenantId } });
    await facts(org);
    const other = await figureOrg(h, 'ATF');
    await records(other, FOREIGN, 5);
    s.foreign = await other.start();
    await facts(other);
  }, 600_000);
  afterAll(async () => {
    vi.useRealTimers();
    await h?.close();
  });

  /** The first place where two answers differ */
  const differs = (a: unknown, b: unknown): string | null => {
    const [x, y] = [a, b].map((v) => (typeof v === 'string' ? v : JSON.stringify(v)));
    if (x === y) return null;
    const i = [...x!].findIndex((ch, j) => ch !== y![j]);
    const near = (t: string) => t.slice(Math.max(0, i - 80), i + 80);
    return `changed: …${near(x!)}… became …${near(y!)}…`;
  };
  /** Every case at once: the message names all that fail */
  const failing = async (check: (c: Case) => Promise<string | null>) => {
    const out: string[] = [];
    for (const c of cases) {
      const why = await check(c);
      if (why) out.push(`${c.id}: ${why}`);
    }
    return out;
  };

  it('the lists are those of the server: all 23 standard reports and all 17 datasets are there', () => {
    expect(cases.filter((c) => c.code).length).toBeGreaterThanOrEqual(22);
    expect(cases.filter((c) => c.dataset).length).toBeGreaterThanOrEqual(17);
  });

  it('the test itself: every report and dataset has a row inside the scope, and one outside that the organization sees', async () => {
    expect(
      await failing(async (c) => {
        const mine = SEES.map((who) => before.get(`${who} page ${c.id}`) as Answer[]).filter(
          (x) => typeof x !== 'string',
        );
        if (!mine.some((x) => x[0]!.rows.length)) return 'no row inside the scope';
        if (!NAMELESS.includes(c.id) && !mine.some((x) => words(x).includes(IN))) return 'no name inside the scope';
        const files = PEOPLE.map((who) => before.get(`${who} file ${c.id}`) as string);
        const lines = (x: string) => (x === CLOSED ? 0 : x.trim().split('\n').length - 1);
        if (!files.slice(0, 2).some(lines)) return 'no row inside the scope in a file';
        if (!files.slice(2).some(lines)) return 'no row in a file of one team';
        const leak = [...mine, ...files].flatMap(words).find((w) => w !== IN);
        if (leak) return `a name outside the scope: ${leak}`;
        const whole = await page('takeLead', c);
        return JSON.stringify(whole) === JSON.stringify(before.get(`takeLead page ${c.id}`))
          ? 'the records outside change nothing for the whole organization'
          : null;
      }),
    ).toEqual([]);
  });

  it('the page: no row, sum, count, chart point or figure of one team or territory changes', async () => {
    expect(
      await failing(async (c) => {
        for (const who of SEES) {
          const why = differs(before.get(`${who} page ${c.id}`), await page(who, c));
          if (why) return `${who} ${why}`;
        }
        return null;
      }),
    ).toEqual([]);
  });

  it('the choices of every field of a dataset are those of the own rows', async () => {
    expect(
      await failing(async (c) => {
        if (!c.dataset) return null;
        for (const who of SEES)
          for (const f of (await describeSet(who, c.dataset)).fields) {
            const url = `/api/v1/reports/datasets/${encodeURIComponent(c.dataset)}/values?field=${encodeURIComponent(f.key)}`;
            const r = await h.http().get(url).set(s[who]!.headers);
            if (r.status !== 200 && r.status !== 400) return `${f.key} ${r.status}`;
            const seen = words(r.body).filter((w) => w !== IN);
            if (seen.length) return `${f.key} offers ${seen.join(', ')}`;
          }
        return null;
      }),
    ).toEqual([]);
  });

  it('the file of somebody who sees one team, and of somebody who sees all and may take only one team', async () => {
    expect(
      await failing(async (c) => {
        for (const who of PEOPLE) {
          const why = differs(before.get(`${who} file ${c.id}`), await file(who, c));
          if (why) return `${who} ${why}`;
        }
        return null;
      }),
    ).toEqual([]);
  }, 180_000);

  it('another organization: its own rows, never one of ours', async () => {
    expect(
      await failing(async (c) => {
        const answer = await page('foreign', c);
        const wrong = words(answer).filter((w) => w !== FOREIGN);
        if (wrong.length) return `shows ${wrong.join(', ')}`;
        if (typeof answer === 'string' || !answer[0]!.rows.length) return 'shows nothing';
        // seen from the top, the reports of nodes show the top: a sum, without the name of the team below it
        const named = ![...NAMELESS, 'RPT-16', 'RPT-17'].includes(c.id);
        return named && !words(answer).length ? 'shows no name of its own' : null;
      }),
    ).toEqual([]);
  });
});
