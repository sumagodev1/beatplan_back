import { randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { vi } from 'vitest';
import { ExportRunner } from '../../src/insights/exports/export-runner.js';
import { NOBODY } from '../../src/insights/exports/report-source.js';
import { EntitlementService } from '../../src/saas/entitlement.service.js';
import { D, figureOrg, type FigureOrg } from '../fixtures/figure-org.js';
import { addFixViewer, FIX } from '../fixtures/kpi-fix.js';
import {
  createHarness,
  DEMO_PASSWORD,
  describeDb,
  type Harness,
  seedTestTenant,
  webLogin,
  type WebSession,
} from '../support/harness.js';
import { reportFile } from '../support/report-file.js';

type Cell = string | boolean | null | { code: string } | { id: string; name: string; node?: string };
type Line = { cells: Record<string, Cell>; reasons?: Record<string, string> };
type Run = {
  subject: string;
  columns: { key: string }[];
  rows: ({ key: string } & Line)[];
  totals: Line;
  pagination: { total: number };
  hiddenFields?: string[];
};
const STANDARD = ['portal.org.access', 'report.standard.view'];
const EXPORTS = ['report.export.run', 'exp.claim.export'];
const RECORDS = [
  ...STANDARD,
  'task.record.view',
  'approval.inbox.view',
  'exp.claim.view',
  'gps.timeline.view',
  ...EXPORTS,
];
/** The week of the records of this spec, before the week of KPI-FIX */
const OWN = { from: '2026-12-14', to: '2026-12-20' };
const BEFORE = { from: '2026-12-07', to: '2026-12-13' };
/** The week of the clock of KPI-FIX (Mon 11 Jan 2027): today and days after it, after the records of KPI-FIX */
const JAN = { from: '2027-01-11', to: '2027-01-17' };
const [MON, TUE, WED, THU, FRI] = ['2026-12-14', '2026-12-15', '2026-12-16', '2026-12-17', '2026-12-18'] as const;
const ist = (day: string, hhmm: string) => new Date(`${day}T${hhmm}:00+05:30`);

/** Dates as MM-DD, times as MM-DD HH:MM in Kolkata; the reason in brackets, or `-` when nothing says why. */
const shown = (r: Line, k: string): string => {
  const c = r.cells[k];
  if (c === null || c === undefined) return r.reasons?.[k] ? `(${r.reasons[k]})` : '-';
  if (typeof c === 'object') return 'name' in c ? c.name : c.code;
  if (/^20\d\d-\d\d-\d\dT/.test(String(c)))
    return new Date(new Date(String(c)).getTime() + 330 * 60_000).toISOString().slice(5, 16).replace('T', ' ');
  return /^20\d\d-\d\d-\d\d$/.test(String(c)) ? String(c).slice(5) : String(c);
};
const table = (r: Run, keys: string[]) => r.rows.map((x) => keys.map((k) => shown(x, k)).join(' | '));
const total = (r: Run, keys: string[]) => keys.map((k) => shown(r.totals, k)).join(' | ');

/**
 * RPT-15, RPT-18, RPT-21 and RPT-24 (PHASE11_CONTRACT §4.2, §4.2c) on records of their own week (14–20 Dec 2026),
 * with people of their own: Tia and Tom in node Work. The request clock is that of KPI-FIX (11 Jan 2027).
 *
 *   Tasks   t1 Tia due Mon 18:00, closed Mon 17:00 · t2 Tia due Tue 18:00, open · t3 Tom due Wed, cancelled
 *           t4 Tom due Thu 18:00, closed Fri 10:00 · t5 Tom due 21 Dec (outside the week)
 *   Requests r1 Tia submitted Mon 10:00, approved Mon 14:00, its step was due at 12:00
 *            r2 Tom submitted Tue 09:00, open; Tia is its approver
 *   Audit   Tia updated a customer (Mon); the admin changed Tom (Tue); a job of the system (Wed)
 *   Claims  C1 Tia: Mon 100 (10 km, GPS 12, approved 90), Tue 50 (no own approved amount); approved 140
 *           C2 Tom: Wed 30, submitted, not decided
 *   In January, around the clock of KPI-FIX (Mon 11 Jan 2027 10:00):
 *   Tasks   t6 Tia due Wed 13 Jan, closed already on Sun 10 Jan · t7 Tom due 11 Jan 06:00, open (overdue since earlier
 *           today) · t8 Tom due 11 Jan 18:00, open (not due yet)
 *   Claims  C3 Tia: Mon 11 Jan 20, submitted and withdrawn again (a draft that keeps its submitted_at)
 */
describeDb('Phase 11 B6c — reports on tasks, approvals, the audit trail and expense claims', () => {
  let h: Harness;
  let org: FigureOrg;
  const s: Record<string, WebSession> = {};
  const ids: Record<string, string> = {};
  const code = { task: { open: '', done: '', cancelled: '' } };
  /** Codes of the master list ageing_bucket of the organization, in its order */
  let ageing: string[] = [];

  beforeAll(async () => {
    h = await createHarness({
      EXPORT_WORKERS: '0',
      EXPORT_SPOOL_DIR: mkdtempSync(path.join(tmpdir(), 'beatplan-work-files-')),
    });
    org = await figureOrg(h, 'RPW');
    const { tenantId } = org;
    const o = h.owner;
    await org.node('Work', 'Root');
    for (const n of ['Tia', 'Tom']) await org.person(n, 'Work');
    const { Tia, Tom } = org.p as Record<'Tia' | 'Tom', string>;
    const states = async (key: string) => {
      const wf = await o.workflowDefinition.findFirstOrThrow({ where: { tenantId, key, isPublished: true } });
      const list = (wf.definition as { states: { code: string; category: string }[] }).states;
      return { version: wf.version, of: (cat: string) => list.find((x) => x.category === cat)!.code };
    };

    // tasks
    const tw = await states('task');
    code.task = { open: tw.of('OPEN'), done: tw.of('DONE'), cancelled: tw.of('CANCELLED') };
    const category = await o.masterValue.findFirstOrThrow({
      where: { tenantId, list: { key: 'task_category' }, deletedAt: null },
      orderBy: { sortOrder: 'asc' },
    });
    ids.category = category.code;
    const batchId = randomUUID();
    const task = (title: string, who: string, due: Date, status: string, closedAt: Date | null = null) =>
      o.task.create({
        data: {
          tenantId,
          batchId,
          title,
          categoryCode: category.code,
          dueAt: due,
          assigneeUserId: who,
          assignedByUserId: org.f.users.A,
          status,
          workflowVersion: tw.version,
          closedAt,
        },
      });
    await task('t1', Tia, ist(MON, '18:00'), code.task.done, ist(MON, '17:00'));
    await task('t2', Tia, ist(TUE, '18:00'), code.task.open);
    await task('t3', Tom, ist(WED, '18:00'), code.task.cancelled);
    await task('t4', Tom, ist(THU, '18:00'), code.task.done, ist(FRI, '10:00'));
    await task('t5', Tom, ist('2026-12-21', '18:00'), code.task.open);
    await task('t6', Tia, ist('2027-01-13', '18:00'), code.task.done, ist('2027-01-10', '12:00'));
    await task('t7', Tom, ist(FIX.today, '06:00'), code.task.open);
    await task('t8', Tom, ist(FIX.today, '18:00'), code.task.open);

    // approval requests
    const request = async (who: string, at: Date, status: string, decidedAt: Date | null, stepDue: Date) => {
      const r = await o.approvalRequest.create({
        data: {
          tenantId,
          ruleKey: 'test',
          ruleVersion: 1,
          entityKey: 'plan',
          recordId: randomUUID(),
          recordVersion: 1,
          title: `request of ${who === Tia ? 'Tia' : 'Tom'}`,
          action: 'submit',
          requesterUserId: who,
          status: status as never,
          stepCount: 1,
          decidedAt,
          createdAt: at,
        },
      });
      const st = await o.approvalStep.create({
        data: {
          tenantId,
          requestId: r.id,
          stepIndex: 0,
          mode: 'ANY',
          status: decidedAt ? 'APPROVED' : 'PENDING',
          startedAt: at,
          dueAt: stepDue,
          decidedAt,
        },
      });
      return { r, st };
    };
    await request(Tia, ist(MON, '10:00'), 'APPROVED', ist(MON, '14:00'), ist(MON, '12:00'));
    const open = await request(Tom, ist(TUE, '09:00'), 'PENDING', null, ist('2027-02-01', '09:00'));
    await o.approvalStepApprover.create({
      data: {
        tenantId,
        requestId: open.r.id,
        stepId: open.st.id,
        userId: Tia,
        status: 'PENDING',
        via: 'ROUTE',
        reason: 'test',
      },
    });

    // audit trail: Dee works one level below Work; the shop Two belongs to Person C of South
    await org.node('Deep', 'Work');
    await org.person('Dee', 'Deep');
    const audit = (actorUserId: string | null, action: string, entity: string, entityId: string, at: Date, x = {}) =>
      o.auditLog.create({
        data: { tenantId, actorUserId, action, entity, entityId, ip: '10.0.0.1', createdAt: at, ...x },
      });
    const shop = async (code: string, name: string, assignedUserId: string) =>
      (await o.customer.create({ data: { id: randomUUID(), tenantId, code, name, assignedUserId } })).id;
    ids.one = await shop('RPW-1', 'Shop One', Tia);
    ids.two = await shop('RPW-2', 'Shop Two', org.f.users.C);
    const day = {
      status: 'PRESENT',
      checkInAt: ist(MON, '09:00').toISOString(),
      checkInLat: 18.5204,
      checkInLng: 73.8567,
      checkInAccuracyM: 9,
      checkInGeofence: 'INSIDE',
      mobile: '9000000099',
    };
    await audit(Tia, 'customer.updated', 'customer', ids.one, ist(MON, '11:00'));
    await audit(Tia, 'attendance.check_in', 'attendance', randomUUID(), ist(MON, '09:00'), { after: day });
    await audit(org.f.users.A, 'user.updated', 'user', Tom, ist(TUE, '11:00'));
    await audit(Tia, 'customer.updated', 'customer', ids.two, ist(TUE, '12:00'));
    await audit(null, 'job.retention', 'tenant', tenantId, ist(WED, '03:00'));
    // support staff act without a user of the organization: about Dee, and about the organization
    const support = { metadata: { platformUserId: randomUUID() } };
    await audit(null, 'support.session_started', 'user', org.p.Dee!, ist(WED, '10:00'), support);
    await audit(null, 'support.settings_viewed', 'tenant', tenantId, ist(WED, '10:05'), support);
    await audit(org.p.Dee!, 'task.updated', 'task', randomUUID(), ist(THU, '10:00'));
    await audit(org.f.users.C, 'visit.updated', 'visit', randomUUID(), ist(THU, '11:00'));

    // in a week of its own: Ter has a place only in the territory tree, Tia only in the reporting tree
    await org.person('Ter', 'Area');
    await audit(Tia, 'user.updated', 'user', org.p.Ter!, ist(BEFORE.from, '11:00'));

    // expense claims
    const cw = await states('expense_claim');
    const types = await o.masterValue.findMany({
      where: { tenantId, list: { key: 'expense_type' }, deletedAt: null },
      orderBy: { sortOrder: 'asc' },
      take: 2,
    });
    [ids.type1, ids.type2] = [types[0]!.code, types[1]!.code];
    ageing = (
      await o.masterValue.findMany({
        where: { tenantId, list: { key: 'ageing_bucket' }, deletedAt: null },
        orderBy: { sortOrder: 'asc' },
      })
    ).map((v) => v.code);
    const claim = (who: string, number: string, status: string, x: object) =>
      o.expenseClaim.create({
        data: {
          tenantId,
          number,
          userId: who,
          periodFrom: D(OWN.from),
          periodTo: D(OWN.to),
          status,
          workflowVersion: cw.version,
          currency: 'INR',
          submittedAt: ist(FRI, '09:00'),
          ...x,
        },
      });
    const c1 = await claim(Tia, 'C1', 'APPROVED', {
      totalAmount: 150,
      approvedAmount: 140,
      decidedAt: ist(FRI, '15:00'),
    });
    const c2 = await claim(Tom, 'C2', 'SUBMITTED', { totalAmount: 30 });
    const item = (claimId: string, typeCode: string, date: string, amount: number, x: object = {}) =>
      o.expenseItem.create({ data: { tenantId, claimId, typeCode, date: D(date), amount, ...x } });
    await item(c1.id, ids.type1, MON, 100, { distanceKm: 10, autoDistanceKm: 12, approvedAmount: 90 });
    await item(c1.id, ids.type2, TUE, 50);
    await item(c2.id, ids.type1, WED, 30);
    // withdrawn: a draft again, with its submitted_at and without a decision
    const draft = (
      await o.workflowDefinition.findFirstOrThrow({ where: { key: 'expense_claim', version: cw.version } })
    ).definition as { states: { code: string; category: string }[] };
    const c3 = await claim(Tia, 'C3', draft.states.find((x) => x.category === 'OPEN')!.code, {
      totalAmount: 20,
      periodFrom: D(JAN.from),
      periodTo: D(JAN.to),
      submittedAt: ist(JAN.from, '09:00'),
    });
    await item(c3.id, ids.type1, JAN.from, 20);
    await o.expenseClaimHistory.create({
      data: {
        tenantId,
        claimId: c1.id,
        kind: 'TRANSITION',
        action: 'approve',
        actorUserId: org.f.users.A,
        at: ist(FRI, '15:00'),
      },
    });

    const AUDIT = [...STANDARD, 'audit.log.view'];
    const AUDIT_FILE = ['report.export.run', 'audit.log.export'];
    const viewers: Record<string, Parameters<typeof addFixViewer>[2]> = {
      // the audit trail of the people of Work and below, and the shops they may see
      work: {
        name: 'Viewer work',
        mobile: '9000007831',
        places: [['ORG_REPORTING', org.n.Work!]],
        grants: [{ scope: 'REPORTING_SUBTREE', keys: [...AUDIT, 'task.record.view', 'customer.record.view'] }],
      },
      // the subtree of South: entries by Person C, and Tia's change of a shop of C is not theirs
      south: {
        name: 'Viewer south',
        mobile: '9000007833',
        places: [['ORG_REPORTING', org.f.nodes.south]],
        grants: [{ scope: 'REPORTING_SUBTREE', keys: AUDIT }],
      },
      // the Root and its child nodes: not Dee, one level further down
      shallow: {
        name: 'Viewer shallow',
        mobile: '9000007834',
        places: [['ORG_REPORTING', org.f.nodes.root]],
        grants: [{ scope: 'REPORTING_SUBTREE', depth: 1, keys: AUDIT }],
      },
      own: { name: 'Viewer own', mobile: '9000007835', places: [], grants: [{ scope: 'OWN', keys: AUDIT }] },
      // the whole trail, but no customer may be named
      org: { name: 'Viewer org', mobile: '9000007836', places: [], grants: [{ scope: 'ORG', keys: AUDIT }] },
      // sees the whole trail, but may export only that of Work
      exporter: {
        name: 'Viewer exporter',
        mobile: '9000007837',
        places: [['ORG_REPORTING', org.n.Work!]],
        grants: [
          { scope: 'ORG', keys: [...AUDIT, 'report.export.run'] },
          { scope: 'REPORTING_SUBTREE', keys: ['audit.log.export'] },
        ],
      },
      // sees the whole trail and every shop, may export only that of Work: a file names only the shops of Work
      shops: {
        name: 'Viewer shops',
        mobile: '9000007838',
        places: [['ORG_REPORTING', org.n.Work!]],
        grants: [
          { scope: 'ORG', keys: [...AUDIT, 'customer.record.view', 'report.export.run'] },
          { scope: 'REPORTING_SUBTREE', keys: ['audit.log.export'] },
        ],
      },
      // an auditor of Work: the screen and the file of the same people
      auditor: {
        name: 'Viewer auditor',
        mobile: '9000007841',
        places: [['ORG_REPORTING', org.n.Work!]],
        grants: [{ scope: 'REPORTING_SUBTREE', keys: [...AUDIT, ...AUDIT_FILE, 'customer.record.view'] }],
      },
      // sees the entries of Work, may export those of the territory: an entry by Tia about Ter is in both
      both: {
        name: 'Viewer both',
        mobile: '9000007842',
        places: [
          ['ORG_REPORTING', org.n.Work!],
          ['TERRITORY', org.f.nodes.area],
        ],
        grants: [
          { scope: 'REPORTING_SUBTREE', keys: [...AUDIT, 'report.export.run'] },
          { scope: 'TERRITORY_SUBTREE', keys: ['audit.log.export'] },
        ],
      },
      // the whole trail on the screen and in the file, but only the shops of Work by name
      wide: {
        name: 'Viewer wide',
        mobile: '9000007843',
        places: [['ORG_REPORTING', org.n.Work!]],
        grants: [
          { scope: 'ORG', keys: [...AUDIT, ...AUDIT_FILE] },
          { scope: 'REPORTING_SUBTREE', keys: ['customer.record.view'] },
        ],
      },
      // tasks, requests and claims of the people of Work, and of South
      lead: {
        name: 'Viewer lead',
        mobile: '9000007839',
        places: [['ORG_REPORTING', org.n.Work!]],
        grants: [{ scope: 'REPORTING_SUBTREE', keys: RECORDS }],
      },
      southLead: {
        name: 'Viewer south lead',
        mobile: '9000007840',
        places: [['ORG_REPORTING', org.f.nodes.south]],
        grants: [{ scope: 'REPORTING_SUBTREE', keys: RECORDS }],
      },
      // the screen of the whole organization, files only of Work; without the key for GPS data
      records: {
        name: 'Viewer records',
        mobile: '9000007849',
        places: [['ORG_REPORTING', org.n.Work!]],
        grants: [
          { scope: 'ORG', keys: RECORDS.filter((k) => !EXPORTS.includes(k) && k !== 'gps.timeline.view') },
          { scope: 'REPORTING_SUBTREE', keys: EXPORTS },
        ],
      },
      // report.data.view never opens the audit trail
      data: {
        name: 'Viewer data',
        mobile: '9000007832',
        places: [],
        grants: [{ scope: 'ORG', keys: [...STANDARD, 'report.data.view'] }],
      },
    };
    for (const [k, v] of Object.entries(viewers)) ids[`viewer.${k}`] = await addFixViewer(h, org.f, v);
    s.admin = await org.start();
    for (const [k, v] of Object.entries(viewers)) s[k] = await webLogin(h, org.f.T.code, v.mobile, DEMO_PASSWORD);
  }, 300_000);
  afterAll(async () => {
    vi.useRealTimers();
    await h.close();
  });

  type Body = { filters?: object; [k: string]: unknown };
  const post = (rpt: string, body: Body = {}, who = 'admin') =>
    h
      .http()
      .post(`/api/v1/reports/${rpt}/run`)
      .set(s[who]!.headers)
      .send({ pageSize: 100, ...body, filters: { period: OWN, ...body.filters } });
  const run = async (...a: Parameters<typeof post>): Promise<Run> => {
    const r = await post(...a);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    return r.body.data as Run;
  };

  describe('RPT-15 Task Completion', () => {
    const KEYS = ['task', 'person', 'state', 'on_time', 'days_late', 'ageing', 'is_due', 'is_closed', 'completion'];

    it('one row per task due in the period, by its due time; Completion % by the rule of the figure', async () => {
      const r = await run('RPT-15', { columns: KEYS, sort: { key: 'due', dir: 'ASC' } });
      const { open, done, cancelled } = code.task;
      expect(table(r, KEYS)).toEqual([
        `t1 | Tia | ${done} | true | 0 | - | 1 | 1 | 100.00`,
        `t2 | Tia | ${open} | false | 27 | ${ageing[1]} | 1 | 0 | 0.00`,
        `t3 | Tom | ${cancelled} | - | - | - | 0 | 0 | -`,
        `t4 | Tom | ${done} | false | 1 | - | 1 | 1 | 100.00`,
      ]);
      // a cancelled task is a row, but in neither number: 2 closed of 3 due
      expect(total(r, ['is_due', 'is_closed', 'completion'])).toBe('3 | 2 | 66.67');
    });

    it('due and closed only up to today: a task due after today is in neither, also when it is closed already', async () => {
      const r = await run('RPT-15', { columns: KEYS, filters: { period: JAN }, sort: { key: 'due', dir: 'ASC' } });
      const { open, done } = code.task;
      expect(table(r, KEYS)).toEqual([
        // overdue since earlier today: 0 days late, in the first group of the master list (from 0 days)
        `t7 | Tom | ${open} | false | 0 | ${ageing[0]} | 1 | 0 | 0.00`,
        `t8 | Tom | ${open} | - | 0 | NOT_DUE | 0 | 0 | -`,
        `t6 | Tia | ${done} | true | 0 | - | 0 | 0 | -`,
      ]);
      expect(total(r, ['is_due', 'is_closed', 'completion'])).toBe('1 | 0 | 0.00');
    });

    it('ageing: the groups of the master list ageing_bucket of the organization, by fromDays and toDays', async () => {
      const r = await run('RPT-15', { columns: ['task', 'days_late', 'ageing'], filters: { state: ['OVERDUE'] } });
      // t2: 27 days late (Tue 15 Dec to Mon 11 Jan), the group of 8 to 30 days
      expect(table(r, ['task', 'days_late', 'ageing'])).toEqual([`t2 | 27 | ${ageing[1]}`]);
      // the organization changes its groups: 0–30 days is one group now
      const { tenantId } = org;
      const list = await h.owner.masterList.findFirstOrThrow({ where: { tenantId, key: 'ageing_bucket' } });
      const one = await h.owner.masterValue.create({
        data: {
          tenantId,
          listId: list.id,
          code: 'D0_30_TEST',
          labels: { en: '0–30 days' },
          sortOrder: 0,
          metadata: { fromDays: 0, toDays: 30 },
        },
      });
      try {
        const again = await run('RPT-15', { columns: ['task', 'ageing'], filters: { state: ['OVERDUE'] } });
        expect(table(again, ['task', 'ageing'])).toEqual(['t2 | D0_30_TEST']);
      } finally {
        await h.owner.masterValue.delete({ where: { id: one.id } });
      }
    });

    it('state OVERDUE: not closed and past its due time; states of the workflow by their code', async () => {
      const over = await run('RPT-15', { columns: ['task'], filters: { state: ['OVERDUE'] } });
      expect(table(over, ['task'])).toEqual(['t2']);
      const cancelled = await run('RPT-15', { columns: ['task'], filters: { state: [code.task.cancelled] } });
      expect(table(cancelled, ['task'])).toEqual(['t3']);
    });
  });

  describe('RPT-18 Approvals Turnaround', () => {
    const KEYS = ['person', 'result', 'steps', 'hours', 'hours_per_step', 'over_sla', 'approver'];

    it('the person is the requester; an open request has hours until now and its current approver', async () => {
      const r = await run('RPT-18', { columns: KEYS, sort: { key: 'submitted', dir: 'ASC' } });
      // r2: from Tue 15 Dec 09:00 to the clock of the request (KPI-FIX now)
      const hours = ((new Date(FIX.now).getTime() - ist(TUE, '09:00').getTime()) / 3_600_000).toFixed(2);
      expect(table(r, KEYS)).toEqual([
        'Tia | APPROVED | 1 | 4.00 | 4.00 | true | -',
        `Tom | - | 1 | ${hours} | - | false | Tia`,
      ]);
      const late = await run('RPT-18', { columns: ['person'], filters: { over_sla: true } });
      expect(table(late, ['person'])).toEqual(['Tia']);
      const open = await run('RPT-18', { columns: ['person'], filters: { result: ['PENDING'] } });
      expect(table(open, ['person'])).toEqual(['Tom']);
    });
  });

  describe('RPT-21 Audit Trail', () => {
    const KEYS = ['actor', 'action', 'object', 'object_name', 'result'];
    /** The ids of the audit list for the same days and the same caller */
    const listed = async (who: string) => {
      const q = { from: ist(OWN.from, '00:00').toISOString(), to: ist('2026-12-21', '00:00').toISOString() };
      const r = await h
        .http()
        .get('/api/v1/admin/audit-logs')
        .query({ ...q, pageSize: 100 })
        .set(s[who]!.headers);
      expect(r.status, JSON.stringify(r.body)).toBe(200);
      return (r.body.data as { id: string }[]).map((x) => x.id).sort();
    };
    const keys = async (who: string) =>
      (await run('RPT-21', { columns: ['action'] }, who)).rows.map((x) => x.key).sort();

    it('exactly the rows of the audit list: ORG, two subtrees, a depth and OWN', async () => {
      for (const who of ['admin', 'org', 'work', 'south', 'shallow', 'own'])
        expect(await keys(who), who).toEqual(await listed(who));
      const actions = async (who: string) =>
        (await run('RPT-21', { columns: ['action'], sort: { key: 'time', dir: 'ASC' } }, who)).rows.map(
          (x) => x.cells.action,
        );
      // Work: Tia, Dee, the change about Tom by Person A, support staff about Dee; not the system, not C
      expect(await actions('work')).toEqual([
        'attendance.check_in',
        'customer.updated',
        'user.updated',
        'customer.updated',
        'support.session_started',
        'task.updated',
      ]);
      // South: none of the people of Work, and nothing about them
      expect(await actions('south')).not.toContain('customer.updated');
      // one level below the Root: Tia, Tom and C, not Dee
      expect(await actions('shallow')).toEqual([
        'attendance.check_in',
        'customer.updated',
        'user.updated',
        'customer.updated',
        'visit.updated',
      ]);
      expect(await actions('own')).toEqual([]);
      // the whole organization: every row of the fixture, the system's and the support staff's too
      expect(await actions('org')).toEqual([
        'attendance.check_in',
        'customer.updated',
        'user.updated',
        'customer.updated',
        'job.retention',
        'support.session_started',
        'support.settings_viewed',
        'task.updated',
        'visit.updated',
      ]);
    });

    it('the filter for the employee: what that person did, and only what was open before (P11-B214)', async () => {
      const asked = { columns: KEYS, sort: { key: 'time', dir: 'ASC' } };
      const { Tia, Tom, Dee } = org.p as Record<'Tia' | 'Tom' | 'Dee', string>;
      const actorOf = new Map(
        (await h.owner.auditLog.findMany({ where: { tenantId: org.tenantId } })).map((x) => [x.id, x.actorUserId]),
      );
      for (const who of ['admin', 'org', 'work', 'shallow']) {
        const all = await run('RPT-21', asked, who);
        for (const userId of [Tia, Tom]) {
          const r = await run('RPT-21', { ...asked, filters: { userId } }, who);
          const own = all.rows.filter((x) => actorOf.get(x.key) === userId);
          expect(r.rows, who).toEqual(own);
          expect(r.pagination.total, who).toBe(own.length);
        }
      }
      // the change about Tom was made by Person A: nothing that Tom did
      const tia = await run('RPT-21', { ...asked, filters: { userId: Tia } }, 'work');
      expect(tia.rows.length).toBe(3);
      expect(new Set(tia.rows.map((x) => JSON.stringify(x.cells.actor))).size).toBe(1);
      expect((await run('RPT-21', { filters: { userId: Tom } }, 'work')).rows).toEqual([]);

      // Person A acts on somebody of Work, so the entry is open there; the person is not, and cannot be asked for
      const A = org.f.users.A;
      expect((await run('RPT-21', { filters: { userId: A } })).rows.length).toBeGreaterThan(0);
      const answer = async (userId: string, who: string) => {
        const r = await post('RPT-21', { filters: { userId } }, who);
        const { code, message } = (r.body as { error: { code: string; message: string } }).error;
        return `${r.status} ${code} ${message}`;
      };
      const nobody = await answer('00000000-0000-4000-8000-000000000001', 'work');
      expect(nobody).toMatch(/^404 /);
      for (const [id, who] of [
        [A, 'work'],
        [Tia, 'south'],
        [Dee, 'shallow'],
        [Tia, 'own'],
      ] as const)
        expect(await answer(id, who), who).toBe(nobody);
      // whoever sees only themself may name themself
      expect((await post('RPT-21', { filters: { userId: ids['viewer.own'] } }, 'own')).status).toBe(200);

      // a file: the same rows, and never more than the scope of the export key opens
      const file = (who: string, userId: string) =>
        reportFile(
          h,
          { tenantId: org.tenantId, userId: ids[`viewer.${who}`]! },
          'RPT-21',
          { ...asked, filters: { period: OWN, userId } } as object,
          2,
        );
      expect((await file('auditor', Tia)).rows.map((x) => x.key)).toEqual(tia.rows.map((x) => x.key));
      expect((await file('exporter', Tia)).rows.map((x) => x.key)).toEqual(tia.rows.map((x) => x.key));
      const c = org.f.users.C;
      expect((await run('RPT-21', { filters: { userId: c } }, 'exporter')).rows.length).toBeGreaterThan(0);
      const closed = await file('exporter', c).then(
        (x) => x.rows.length,
        () => 0,
      );
      expect(closed).toBe(0);
    });

    it('names: a person inside the openings, a shop only with its key, its scope and the module', async () => {
      const name = async (who: string) =>
        table(
          await run('RPT-21', { columns: KEYS, filters: {}, q: 'updated', sort: { key: 'time', dir: 'ASC' } }, who),
          KEYS,
        );
      expect(await name('admin')).toEqual([
        'Tia | customer.updated | customer | Shop One | SUCCESS',
        'Person A | user.updated | user | Tom | SUCCESS',
        'Tia | customer.updated | customer | Shop Two | SUCCESS',
        'Dee | task.updated | task | - | SUCCESS',
        'Person C | visit.updated | visit | - | SUCCESS',
      ]);
      // Shop Two is a shop of South: the id stays, the name does not come
      expect(await name('work')).toEqual([
        'Tia | customer.updated | customer | Shop One | SUCCESS',
        'Person A | user.updated | user | Tom | SUCCESS',
        'Tia | customer.updated | customer | - | SUCCESS',
        'Dee | task.updated | task | - | SUCCESS',
      ]);
      // the whole trail without customer.record.view: no shop is named
      expect((await name('org')).filter((x) => x.includes('| customer |'))).toEqual([
        'Tia | customer.updated | customer | - | SUCCESS',
        'Tia | customer.updated | customer | - | SUCCESS',
      ]);
      // the module of customers off: no shop is named, not even for the admin
      const entitlements = h.app.get(EntitlementService);
      const load = entitlements.snapshot.bind(entitlements);
      const spy = vi.spyOn(entitlements, 'snapshot').mockImplementation(async (tenantId) => {
        const x = await load(tenantId);
        const modules = x.entitlements.modules as unknown;
        return {
          ...x,
          entitlements: {
            ...x.entitlements,
            modules: (Array.isArray(modules)
              ? modules.filter((m) => m !== 'customers')
              : { ...(modules as object), customers: false }) as never,
          },
        };
      });
      try {
        expect((await name('admin')).filter((x) => x.includes('| customer |'))).toEqual([
          'Tia | customer.updated | customer | - | SUCCESS',
          'Tia | customer.updated | customer | - | SUCCESS',
        ]);
      } finally {
        spy.mockRestore();
      }
    });

    it('a check-in shows no position and no phone number; the stored row keeps them (P11-C83)', async () => {
      const r = await run('RPT-21', { columns: ['action', 'after'], q: 'attendance' });
      const after = JSON.parse(r.rows[0]!.cells.after as string) as Record<string, unknown>;
      expect(after).toEqual({
        status: 'PRESENT',
        checkInAt: ist(MON, '09:00').toISOString(),
        checkInLat: '[hidden]',
        checkInLng: '[hidden]',
        checkInAccuracyM: '[hidden]',
        // inside or outside is no position (§4.2d)
        checkInGeofence: 'INSIDE',
        mobile: '[hidden]',
      });
      const stored = await h.owner.auditLog.findUniqueOrThrow({ where: { id: r.rows[0]!.key } });
      expect(stored.after).toMatchObject({ checkInLat: 18.5204, mobile: '9000000099' });
      // what is hidden is neither sorted nor searched
      expect((await post('RPT-21', { sort: { key: 'after', dir: 'ASC' } })).status).toBe(400);
      expect((await run('RPT-21', { q: '18.5204' })).rows).toEqual([]);
    });

    it('a file holds only what the scope of the export key opens, and hides positions as the screen does', async () => {
      const input: object = { filters: { period: OWN }, columns: ['action', 'after'] };
      expect(await keys('exporter')).toEqual(await listed('admin'));
      const file = await reportFile(h, { tenantId: org.tenantId, userId: ids['viewer.exporter']! }, 'RPT-21', input, 4);
      const actionOf = new Map((await run('RPT-21', { columns: ['action'] })).rows.map((x) => [x.key, x.cells.action]));
      const named = (list: string[]) => list.map((k) => JSON.stringify(actionOf.get(k) ?? null)).sort();
      expect(named(file.rows.map((x) => x.key))).toEqual(named(await listed('work')));
      expect(JSON.stringify(file.rows)).not.toContain('18.5204');
    });

    it('a file names a customer only inside the scope of the export keys too (review of c47bf95)', async () => {
      const input = { filters: { period: OWN }, columns: ['object', 'object_name'] };
      const shown = (rows: { cells: Record<string, unknown> }[]) =>
        rows
          .filter((x) => x.cells.object === 'customer')
          .map((x) => `${x.cells.object as string} ${String(x.cells.object_name)}`)
          .sort();
      // on the screen the whole organization: both shops by name
      expect(shown((await run('RPT-21', input, 'shops')).rows)).toEqual(['customer Shop One', 'customer Shop Two']);
      // the file holds Tia's two changes (Work), but Shop Two belongs to Person C of South: no name
      const file = await reportFile(
        h,
        { tenantId: org.tenantId, userId: ids['viewer.shops']! },
        'RPT-21',
        input as object,
        1,
      );
      expect(shown(file.rows)).toEqual(['customer Shop One', 'customer null']);
    });

    it('report.data.view never opens it; another organization sees none of it', async () => {
      expect((await post('RPT-21', {}, 'data')).status).toBe(403);
      const T = await seedTestTenant(h, 'RPWF');
      s.foreign = await webLogin(h, T.code, T.adminEmail, DEMO_PASSWORD);
      const r = await run('RPT-21', { columns: ['action'] }, 'foreign');
      expect(r.rows.map((x) => x.cells.action)).not.toContain('customer.updated');
      expect(r.rows.map((x) => x.key)).not.toContain((await keys('admin'))[0]);
    });
  });

  describe('RPT-24 Expense Claims', () => {
    const KEYS = ['claim', 'person', 'item_date', 'type', 'claimed', 'approved', 'distance', 'gps_km', 'pending'];

    it('one row per claim: its first expense date, approved only when decided; pending claims add up', async () => {
      const r = await run('RPT-24', { columns: KEYS, sort: { key: 'item_date', dir: 'ASC' } });
      expect(table(r, KEYS)).toEqual([
        'C1 | Tia | 12-14 | MIXED | 150.00 | 140.00 | 10.00 | 12.00 | 0',
        `C2 | Tom | 12-16 | ${ids.type1} | 30.00 | - | - | - | 1`,
      ]);
      expect(total(r, ['claimed', 'approved', 'pending'])).toBe('180.00 | 140.00 | 1');
    });

    it('one row per expense: an item without its own approved amount counts with the claimed one', async () => {
      const r = await run('RPT-24', {
        columns: KEYS,
        filters: { level: ['ITEM'] },
        sort: { key: 'item_date', dir: 'ASC' },
      });
      expect(table(r, KEYS)).toEqual([
        `C1 | Tia | 12-14 | ${ids.type1} | 100.00 | 90.00 | 10.00 | 12.00 | -`,
        `C1 | Tia | 12-15 | ${ids.type2} | 50.00 | 50.00 | - | - | -`,
        `C2 | Tom | 12-16 | ${ids.type1} | 30.00 | - | - | - | -`,
      ]);
      const typed = await run('RPT-24', { columns: ['claim'], filters: { type: [ids.type2] } });
      expect(table(typed, ['claim'])).toEqual(['C1']);
    });

    it('pending: submitted, not decided and in a state of the category IN_PROGRESS; a withdrawn claim is not', async () => {
      const r = await run('RPT-24', { columns: ['claim', 'person', 'pending'], filters: { period: JAN } });
      expect(table(r, ['claim', 'person', 'pending'])).toEqual(['C3 | Tia | 0']);
      expect(total(r, ['pending'])).toBe('0');
    });
  });

  describe('scope, filters and files of RPT-15, RPT-18 and RPT-24', () => {
    /** The report, a column that names a row, and its rows of Tia, Tom and all in the week */
    const REPORTS = [
      { code: 'RPT-15', key: 'task', tia: ['t1', 't2'], tom: ['t3', 't4'], sort: 'person' },
      { code: 'RPT-18', key: 'title', tia: ['request of Tia'], tom: ['request of Tom'], sort: 'steps' },
      { code: 'RPT-24', key: 'claim', tia: ['C1'], tom: ['C2'], sort: 'receipt' },
    ] as const;
    const named = async (code: string, key: string, who: string, filters: object = {}) =>
      (await run(code, { columns: [key], filters }, who)).rows.map((x) => x.cells[key] as string).sort();
    const file = (who: string, code: string, body: object, limit: number) =>
      reportFile(
        h,
        { tenantId: org.tenantId, userId: ids[`viewer.${who}`]! },
        code,
        { filters: { period: OWN }, ...body } as object,
        limit,
      );
    const place = (userId: string) => ({ tenantId: org.tenantId, treeKey: 'ORG_REPORTING', userId });

    it('a record belongs to its person: seen where they are placed today, never by another line', async () => {
      for (const r of REPORTS) {
        const all = [...r.tia, ...r.tom].sort();
        expect(await named(r.code, r.key, 'admin'), r.code).toEqual(all);
        expect(await named(r.code, r.key, 'lead'), r.code).toEqual(all);
        expect(await named(r.code, r.key, 'southLead'), r.code).toEqual([]);
        // a person of the other line is unknown as a filter
        expect((await post(r.code, { filters: { userId: org.p.Tia } }, 'southLead')).status, r.code).toBe(404);
      }
      // Tom goes to South today: his records of the week go with him
      const today = D(FIX.today);
      const old = await h.owner.nodeUserAssignment.findFirstOrThrow({ where: place(org.p.Tom!) });
      await h.owner.nodeUserAssignment.update({ where: { id: old.id }, data: { effectiveTo: D('2027-01-10') } });
      const { id: _, ...copy } = old;
      const moved = await h.owner.nodeUserAssignment.create({
        data: { ...copy, nodeId: org.f.nodes.south, effectiveFrom: today, effectiveTo: null },
      });
      const bump = () =>
        h.owner.tenant.update({ where: { id: org.tenantId }, data: { authzVersion: { increment: 1 } } });
      await bump();
      try {
        for (const r of REPORTS) {
          expect(await named(r.code, r.key, 'lead'), r.code).toEqual([...r.tia].sort());
          expect(await named(r.code, r.key, 'southLead'), r.code).toEqual([...r.tom].sort());
          // the filter goes by the place of the day: Tom's records of December are records of Work
          expect(await named(r.code, r.key, 'admin', { nodeId: org.n.Work }), r.code).toEqual(
            [...r.tia, ...r.tom].sort(),
          );
          expect(await named(r.code, r.key, 'admin', { nodeId: org.f.nodes.south }), r.code).toEqual([]);
        }
      } finally {
        await h.owner.nodeUserAssignment.delete({ where: { id: moved.id } });
        await h.owner.nodeUserAssignment.update({ where: { id: old.id }, data: { effectiveTo: null } });
        await bump();
      }
    });

    it('somebody who left the company: only the whole organization sees the records, when it asks for them', async () => {
      await h.owner.user.update({ where: { id: org.p.Tom! }, data: { status: 'INACTIVE' } });
      try {
        for (const r of REPORTS) {
          expect(await named(r.code, r.key, 'admin'), r.code).toEqual([...r.tia].sort());
          expect(await named(r.code, r.key, 'admin', { includeInactive: true }), r.code).toEqual(
            [...r.tia, ...r.tom].sort(),
          );
          expect(await named(r.code, r.key, 'lead'), r.code).toEqual([...r.tia].sort());
        }
      } finally {
        await h.owner.user.update({ where: { id: org.p.Tom! }, data: { status: 'ACTIVE' } });
      }
    });

    it('a file is the page, whatever the size of its batches, also when all rows have the same value', async () => {
      for (const r of REPORTS)
        for (const dir of ['ASC', 'DESC'] as const) {
          const body = { columns: [...new Set([r.key, 'person', r.sort])], sort: { key: r.sort, dir } };
          const page = (await run(r.code, body, 'lead')).rows.map((x) => x.key);
          for (const limit of [1, 2, 100])
            expect(
              (await file('lead', r.code, body, limit)).rows.map((x) => x.key),
              `${r.code} ${dir} ${limit}`,
            ).toEqual(page);
        }
    });

    it('a file holds only what the keys for files open; GPS distances need their own key', async () => {
      // Tom belongs to South for a moment: on the screen of the whole organization, not in a file of Work
      const was = await h.owner.nodeUserAssignment.findFirstOrThrow({ where: place(org.p.Tom!) });
      await h.owner.nodeUserAssignment.update({ where: { id: was.id }, data: { nodeId: org.f.nodes.south } });
      try {
        for (const r of REPORTS) {
          expect(await named(r.code, r.key, 'records'), r.code).toEqual([...r.tia, ...r.tom].sort());
          const f = await file('records', r.code, { columns: [r.key] }, 1);
          expect(f.rows.map((x) => x.cells[r.key] as string).sort(), r.code).toEqual([...r.tia].sort());
          expect(f.narrower, r.code).toBe(true);
        }
      } finally {
        await h.owner.nodeUserAssignment.update({ where: { id: was.id }, data: { nodeId: org.n.Work! } });
      }
      const closed = await run('RPT-24', { columns: ['claim', 'gps_km'] }, 'records');
      expect([closed.columns.map((c) => c.key), closed.hiddenFields]).toEqual([['claim'], ['GPS distance (km)']]);
      const open = await run('RPT-24', { columns: ['claim', 'gps_km'], sort: { key: 'claim', dir: 'ASC' } }, 'lead');
      expect(open.rows.map((x) => x.cells.gps_km)).toEqual(['12.00', null]);
    });

    it('another organization sees none of it', async () => {
      const T = await seedTestTenant(h, 'RPWG');
      s.stranger = await webLogin(h, T.code, T.adminEmail, DEMO_PASSWORD);
      for (const r of REPORTS) {
        expect(await named(r.code, r.key, 'stranger'), r.code).toEqual([]);
        expect((await post(r.code, { filters: { nodeId: org.n.Work } }, 'stranger')).status, r.code).toBe(404);
      }
    });
  });

  // ───────────────────────────── the export center: request, file, download ─────────────────────────────
  describe('files of a smaller scope in the export center (review of c884a66)', () => {
    const bump = () => h.owner.tenant.update({ where: { id: org.tenantId }, data: { authzVersion: { increment: 1 } } });
    const send = (who: string, p: string, body: object = {}) =>
      h
        .http()
        .post(`/api/v1${p}`)
        .set({ ...s[who]!.headers, 'Idempotency-Key': randomUUID() })
        .send(body);
    const make = async (who: string, report: string, columns: string[], period = OWN) => {
      const r = await send(who, '/reports/exports', {
        source: { report },
        filters: { period },
        columns,
        format: 'CSV',
        locale: 'en',
      });
      expect(r.status, JSON.stringify(r.body)).toBe(202);
      const id = r.body.data.id as string;
      await h.app.get(ExportRunner).drain();
      const job = await h.owner.exportJob.findUniqueOrThrow({ where: { id } });
      expect(`${report} ${who} ${job.status} ${job.reason} ${job.error}`).toBe(`${report} ${who} READY null null`);
      return { id, job, subjects: await h.owner.exportJobSubject.findUniqueOrThrow({ where: { jobId: id } }) };
    };
    const load = async (who: string, id: string) => {
      const r = await send(who, `/reports/exports/${id}/download`);
      return r.status === 200 ? 200 : (r.body.error?.code as string);
    };
    const LOST = 'EXPORT_SCOPE_CHANGED';
    /** While `name` has no place in the tree any more */
    const without = async (name: string, treeKey: string, then: () => Promise<void>) => {
      const where = { tenantId: org.tenantId, userId: org.p[name]!, treeKey };
      const [place] = await h.owner.nodeUserAssignment.findMany({ where });
      await h.owner.nodeUserAssignment.deleteMany({ where });
      await bump();
      try {
        await then();
      } finally {
        await h.owner.nodeUserAssignment.create({ data: place! });
        await bump();
      }
    };
    const ofShop = async (assignedUserId: string) => {
      await h.owner.customer.update({ where: { id: ids.one! }, data: { assignedUserId } });
      await bump();
    };
    const sorted = (names: string[]) => names.map((n) => org.p[n]!).sort();
    const ALL = ['time', 'actor', 'action', 'object', 'object_name'];

    it('RPT-21: a team auditor gets the file; it goes by the people of its entries', async () => {
      const { id, job, subjects } = await make('auditor', 'RPT-21', ALL);
      expect(job.rowCount).toBe((await run('RPT-21', {}, 'auditor')).pagination.total);
      // whose entries they are, by the actor or by the person an entry is about; never somebody outside Work
      expect([...subjects.userIds].sort()).toEqual(sorted(['Dee', 'Tia', 'Tom']));
      // Shop Two is in an entry of Tia, but not named: it belongs to South
      expect(subjects.customerIds).toEqual([ids.one]);
      expect(await load('auditor', id)).toBe(200);
    });

    it('RPT-21: an actor, a person an entry is about, or a named shop that left the team closes the file', async () => {
      for (const name of ['Dee', 'Tom']) {
        const { id } = await make('auditor', 'RPT-21', ALL);
        await without(name, 'ORG_REPORTING', async () => {
          expect(await load('auditor', id), name).toBe(LOST);
        });
      }
      const [named, unnamed] = [
        await make('auditor', 'RPT-21', ALL),
        await make('auditor', 'RPT-21', ['time', 'actor', 'object']),
      ];
      expect(unnamed.subjects.customerIds).toEqual([]);
      await ofShop(org.f.users.C);
      try {
        expect(await load('auditor', named.id)).toBe(LOST);
        expect(await load('auditor', unnamed.id)).toBe(200);
      } finally {
        await ofShop(org.p.Tia!);
      }
    });

    it('RPT-21: an entry open by its actor in one scope and its person in the other goes with either of them', async () => {
      for (const [name, tree] of [
        ['Ter', 'TERRITORY'],
        ['Tia', 'ORG_REPORTING'],
      ] as const) {
        const { id, job, subjects } = await make('both', 'RPT-21', ALL, BEFORE);
        expect(job.rowCount).toBe(1);
        expect([...subjects.userIds].sort()).toEqual(sorted(['Ter', 'Tia']));
        await without(name, tree, async () => {
          expect(await load('both', id), name).toBe(LOST);
        });
      }
    });

    it('RPT-21 of the whole organization: a move changes nothing, but a shop named by a smaller scope does', async () => {
      const [people, shops] = [await make('wide', 'RPT-21', ALL), await make('wide', 'RPT-21', ALL)];
      await without('Dee', 'ORG_REPORTING', async () => {
        expect(await load('wide', people.id)).toBe(200);
      });
      await ofShop(org.f.users.C);
      try {
        expect(await load('wide', shops.id)).toBe(LOST);
      } finally {
        await ofShop(org.p.Tia!);
      }
    });

    it('RPT-21: rows of the whole organization never pass into a smaller scope, also after a change on the way', async () => {
      const org1 = await make('wide', 'RPT-21', ALL);
      expect(org1.subjects.userIds).toEqual([NOBODY]);
      const mine = await h.owner.userRole.findMany({ where: { userId: ids['viewer.wide']! } });
      const role = await h.owner.role.findFirstOrThrow({
        where: { id: { in: mine.map((r) => r.roleId) }, dataScope: 'ORG' },
      });
      const scoped = async (dataScope: 'ORG' | 'REPORTING_SUBTREE') => {
        await h.owner.role.update({ where: { id: role.id }, data: { dataScope } });
        await bump();
      };
      await scoped('REPORTING_SUBTREE');
      try {
        expect(await load('wide', org1.id)).toBe(LOST);
      } finally {
        await scoped('ORG');
      }
      // a file of the team into which a batch went while the role was that of the whole organization
      const { id, subjects } = await make('auditor', 'RPT-21', ALL);
      const { openBits, userIds } = subjects;
      await h.owner.exportJobSubject.update({
        where: { jobId: id },
        data: { userIds: [NOBODY, ...userIds], openBits: [0b11111, ...openBits] },
      });
      expect(await load('auditor', id)).toBe(LOST);
    });

    it('RPT-15, 18 and 24: the same for tasks, requests and claims of a team', async () => {
      for (const [code, column] of [
        ['RPT-15', 'task'],
        ['RPT-18', 'title'],
        ['RPT-24', 'claim'],
      ] as const) {
        const { id, subjects } = await make('lead', code, [column, 'person']);
        expect([...subjects.userIds].sort(), code).toEqual(sorted(['Tia', 'Tom']));
        expect(await load('lead', id), code).toBe(200);
        await without('Tom', 'ORG_REPORTING', async () => {
          expect(await load('lead', id), code).toBe(LOST);
        });
      }
    });
  });
});
