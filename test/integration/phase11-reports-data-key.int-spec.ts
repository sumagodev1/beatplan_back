import { randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { vi } from 'vitest';
import { ExportRunner } from '../../src/insights/exports/export-runner.js';
import type { Prisma } from '../../src/generated/prisma/client.js';
import { figureOrg, type FigureOrg } from '../fixtures/figure-org.js';
import { addFixViewer, FIX } from '../fixtures/kpi-fix.js';
import {
  createHarness,
  DEMO_PASSWORD,
  describeDb,
  type Harness,
  webLogin,
  type WebSession,
} from '../support/harness.js';

type Named = { id: string; name: string };
type Line = { cells: Record<string, unknown>; reasons?: Record<string, string>; changedSinceClosure?: true };
type Run = {
  columns: { key: string; label: string }[];
  rows: ({ key: string } & Line)[];
  totals: Line;
  hiddenFields?: string[];
  pagination: { total: number };
};
type Body = { filters?: object; columns?: string[]; sort?: object; q?: string };
const WEEK = { from: FIX.from, to: FIX.to };
const [MON, TUE] = FIX.days as [string, string];
const STANDARD = ['portal.org.access', 'report.standard.view'];
const DATA = [...STANDARD, 'report.data.view', 'report.export.run'];
/** Every key behind the figures of these reports, but not the one for locations */
const OWN = [
  'visit.record.view',
  'plan.record.view',
  'customer.record.view',
  'att.record.view',
  'task.record.view',
  'target.record.view',
  'order.record.view',
  'collection.record.view',
];
const sub = 'REPORTING_SUBTREE' as const;
const FIGURES = ['RPT-14', 'RPT-16', 'RPT-17'];

/**
 * `report.data.view` in the four reports whose rows are figures (P11-B204): it opens the rows AND their figures, in its
 * own scope, without the keys of the modules. What it never does is here too, one test for each limit.
 *
 *   East  Ann: Mon 4 planned, 3 done, 10 km    Tue 2, 2
 *   West  Bob: Mon 5 planned, 4 done, 7 km
 */
describeDb(
  'Phase 11 B6c — the key for the data of all reports opens the figures of four reports, and nothing else',
  () => {
    let h: Harness;
    let org: FigureOrg;
    const s: Record<string, WebSession> = {};
    const ids: Record<string, string> = {};
    const types = { visits: '', km: 'RPK_KM' };

    beforeAll(async () => {
      h = await createHarness({
        EXPORT_WORKERS: '0',
        EXPORT_SPOOL_DIR: mkdtempSync(path.join(tmpdir(), 'beatplan-data-key-')),
      });
      org = await figureOrg(h, 'RPK');
      const { tenantId, f } = org;
      await org.node('East', 'Root');
      await org.node('West', 'Root');
      // a place without anybody: the only row below East
      await org.node('East 1', 'East');
      await org.person('Ann', 'East');
      await org.person('Bob', 'West');

      // targets of the week: visits, and kilometres by a type of the organization's own that is measured by locations
      const list = await h.owner.masterValue.findMany({ where: { tenantId, list: { key: 'target_type' } } });
      const visits = list.find((x) => (x.metadata as { kpiKey?: string }).kpiKey === 'completed_visits')!;
      types.visits = visits.code;
      const labels = { en: 'Kilometres', hi: 'Kilometres', mr: 'Kilometres' };
      await h.owner.masterValue.create({
        data: {
          tenantId,
          listId: visits.listId,
          code: types.km,
          labels,
          metadata: { unit: 'DISTANCE', aggregation: 'SUM', kpiKey: 'distance_travelled' },
        },
      });
      const w = await h.owner.workflowDefinition.findFirstOrThrow({
        where: { tenantId, key: 'target', isPublished: true },
      });
      for (const [node, typeCode, value, who, share] of [
        ['East', types.visits, 20, 'Ann', 10],
        ['West', types.visits, 8, 'Bob', 8],
        ['East', types.km, 40, 'Ann', 25],
      ] as const) {
        const t = await h.owner.target.create({
          data: {
            tenantId,
            periodId: f.periods.week,
            nodeId: org.n[node]!,
            typeCode,
            value,
            status: 'PUBLISHED',
            workflowVersion: w.version,
          },
        });
        await h.owner.targetAllocation.create({
          data: { tenantId, targetId: t.id, userId: org.p[who]!, value: share },
        });
      }

      const viewers: Record<string, Omit<Parameters<typeof addFixViewer>[2], 'name' | 'mobile'>> = {
        // the data of all reports, and the screens of figures and the builder without any key of a module
        data: { places: [], grants: [{ scope: 'ORG', keys: [...DATA, 'dashboard.org.view', 'report.builder.use'] }] },
        // the same for East only; the standard reports of everybody
        east: {
          places: [['ORG_REPORTING', org.n.East!]],
          grants: [
            { scope: 'ORG', keys: STANDARD },
            { scope: sub, keys: ['report.data.view', 'report.export.run'] },
          ],
        },
        // own keys below East, the data key in the territory: two ways, each with its own scope
        both: {
          places: [
            ['ORG_REPORTING', org.n.East!],
            ['TERRITORY', f.nodes.area],
          ],
          grants: [
            { scope: 'ORG', keys: STANDARD },
            { scope: sub, keys: OWN },
            { scope: 'TERRITORY_SUBTREE', keys: ['report.data.view'] },
          ],
        },
        // the other way round: own keys in the territory, the data key below East
        turned: {
          places: [
            ['ORG_REPORTING', org.n.East!],
            ['TERRITORY', f.nodes.area],
          ],
          grants: [
            { scope: 'ORG', keys: STANDARD },
            { scope: 'TERRITORY_SUBTREE', keys: OWN },
            { scope: sub, keys: ['report.data.view'] },
          ],
        },
        // data of everybody, files of East only
        filer: {
          places: [['ORG_REPORTING', org.n.East!]],
          grants: [
            { scope: 'ORG', keys: [...STANDARD, 'report.data.view'] },
            { scope: sub, keys: ['report.export.run'] },
          ],
        },
        // own keys of everybody and the data key: loses the second one
        loser: {
          places: [],
          grants: [
            { scope: 'ORG', keys: [...STANDARD, 'report.export.run', ...OWN] },
            { scope: 'ORG', keys: ['report.data.view'] },
          ],
        },
        // the reports of everybody by their own keys, locations of East only, or only their own
        near: {
          places: [['ORG_REPORTING', org.n.East!]],
          grants: [
            { scope: 'ORG', keys: [...STANDARD, 'report.export.run', ...OWN] },
            { scope: sub, keys: ['gps.timeline.view'] },
          ],
        },
        self: {
          places: [['ORG_REPORTING', org.n.East!]],
          grants: [
            { scope: 'ORG', keys: [...STANDARD, 'report.export.run', ...OWN] },
            { scope: 'OWN', keys: ['gps.timeline.view'] },
          ],
        },
        // only their own records, and the key for locations of their own
        own: { places: [['ORG_REPORTING', org.n.East!]], grants: [{ scope: 'OWN', keys: [...STANDARD, ...OWN] }] },
      };
      const mobiles: Record<string, string> = {};
      for (const [i, [k, v]] of Object.entries(viewers).entries()) {
        mobiles[k] = `90000084${String(i).padStart(2, '0')}`;
        ids[k] = await addFixViewer(h, f, { ...v, name: `Data ${k}`, mobile: mobiles[k] });
      }
      // the platform's score of visits, attendance and tasks is switched off until an organization wants it
      await h.owner.kpiDefinition.updateMany({
        where: { tenantId, code: 'productivity_score' },
        data: { active: true },
      });
      s.admin = await org.start();
      const day = (who: string, at: string, on: string, planned: number, done: number, km: number) =>
        org.fact(who, at, on, {
          plannedVisits: planned,
          plannedToDate: planned,
          completedVisits: done,
          completedPlannedVisits: done,
          distanceKm: km,
        });
      await day('Ann', 'East', MON, 4, 3, 10);
      await day('Ann', 'East', TUE, 2, 2, 0);
      await day('Bob', 'West', MON, 5, 4, 7);
      for (const [k, mobile] of Object.entries(mobiles)) s[k] = await webLogin(h, f.T.code, mobile, DEMO_PASSWORD);
    }, 300_000);
    afterAll(async () => {
      vi.useRealTimers();
      await h?.close();
    });

    /** The role by which this person holds the key loses all of its keys; `back` gives them again. */
    const drop = async (who: string, key: string) => {
      const mine = await h.owner.userRole.findMany({ where: { tenantId: org.tenantId, userId: ids[who]! } });
      const role = await h.owner.role.findFirstOrThrow({
        where: { id: { in: mine.map((x) => x.roleId) }, permissionKeys: { has: key } },
      });
      const set = async (permissionKeys: string[]) => {
        await h.owner.role.update({ where: { id: role.id }, data: { permissionKeys } });
        await bump();
      };
      await set([]);
      return { back: () => set(role.permissionKeys) };
    };

    const get = (who: string, p: string) => h.http().get(`/api/v1${p}`).set(s[who]!.headers);
    const send = (who: string, p: string, body: object = {}) =>
      h
        .http()
        .post(`/api/v1${p}`)
        .set({ ...s[who]!.headers, 'Idempotency-Key': randomUUID() })
        .send(body);
    const post = (who: string, code: string, body: Body = {}) =>
      send(who, `/reports/${code}/run`, { pageSize: 100, ...body, filters: { period: WEEK, ...body.filters } });
    const run = async (who: string, code: string, body: Body = {}): Promise<Run> => {
      const r = await post(who, code, body);
      expect(r.status, `${who} ${code} ${JSON.stringify(r.body)}`).toBe(200);
      return r.body.data as Run;
    };
    const columns = async (who: string, code: string) => {
      const r = await get(who, `/reports/${code}`);
      expect(r.status, `${who} ${code}`).toBe(200);
      return (r.body.data.columns as { key: string }[]).map((c) => c.key);
    };
    const byName = (code: string) => ({ key: code === 'RPT-14' ? 'person' : 'node', dir: 'ASC' });
    const nameOf = (x: Line) => ((x.cells.person ?? x.cells.node ?? x.cells.subject) as Named | null)?.name ?? 'total';
    const row = (r: Run, name: string) => r.rows.find((x) => nameOf(x) === name)!;
    const names = (r: Run) => r.rows.map(nameOf).filter((n) => !n.startsWith('Data '));
    /** A shown value, or the reason why there is none */
    const at = (x: Line, key: string) => x.cells[key] ?? x.reasons?.[key] ?? '-';
    const bump = () => h.owner.tenant.update({ where: { id: org.tenantId }, data: { authzVersion: { increment: 1 } } });

    it.each(FIGURES)(
      '%s: every figure but the locations, with the values of somebody who holds all keys',
      async (code) => {
        const offered = await columns('data', code);
        const all = await columns('admin', code);
        expect(offered).toEqual(all.filter((k) => k !== 'distance_travelled'));
        // Achievement % is of one type at a time: visits here, a type of locations below
        const body = {
          columns: offered,
          sort: byName(code),
          filters: { target_type: [types.visits], ...(code === 'RPT-16' ? { nodeId: org.n.Root } : {}) },
        };
        const mine = await run('data', code, body);
        const full = await run('admin', code, body);
        expect(mine.rows.length).toBeGreaterThan(0);
        expect(mine.rows).toEqual(full.rows);
        expect(mine.totals).toEqual(full.totals);
        if (code !== 'RPT-17')
          expect(at(row(mine, code === 'RPT-14' ? 'Ann' : 'East'), 'completed_visits')).toBe('5.00');
      },
    );

    it('only in the scope of the key: East, never West, also under a wider key for the reports', async () => {
      const people = await run('east', 'RPT-14', { columns: ['person', 'completed_visits'], sort: byName('RPT-14') });
      expect(names(people)).toEqual(['Ann']);
      expect(at(row(people, 'Ann'), 'completed_visits')).toBe('5.00');
      expect(at(people.totals, 'completed_visits')).toBe('5.00');
      expect((await run('east', 'RPT-14', { q: 'Bob' })).rows).toEqual([]);
      for (const code of ['RPT-14', 'RPT-16', 'RPT-23'])
        expect((await post('east', code, { filters: { nodeId: org.n.West } })).status, code).toBe(404);
      const targets = await run('east', 'RPT-23', { filters: { target_type: [types.visits] } });
      expect(names(targets).sort()).toEqual(['Ann', 'East']);
      expect(at(row(targets, 'East'), 'actual')).toBe('5.00');
    });

    it('with both ways each opens its own part: East by the keys of the modules, the territory by the data key', async () => {
      const people = await run('both', 'RPT-14', {
        filters: { nodeId: org.n.East },
        columns: ['person', 'completed_visits'],
        sort: byName('RPT-14'),
      });
      expect(names(people)).toEqual(['Ann']);
      expect(at(row(people, 'Ann'), 'completed_visits')).toBe('5.00');
      const area = {
        filters: { territoryNodeId: org.f.nodes.area },
        columns: ['node', 'completed_visits', 'coverage_pct'],
      };
      expect((await run('both', 'RPT-17', area)).totals).toEqual((await run('admin', 'RPT-17', area)).totals);
      // neither way opens West
      expect((await post('both', 'RPT-14', { filters: { nodeId: org.n.West } })).status).toBe(404);
      // the data key alone, without its territory, opens nothing of the reporting tree
      const { back } = await drop('both', OWN[0]!);
      try {
        expect((await post('both', 'RPT-14', { filters: { nodeId: org.n.East } })).status).toBe(404);
      } finally {
        await back();
      }
    });

    it('nothing chosen: a report of nodes starts at the node that is open in its own tree, whichever key opens it', async () => {
      for (const [who, code, chosen] of [
        ['both', 'RPT-17', { territoryNodeId: org.f.nodes.area }],
        ['turned', 'RPT-16', { nodeId: org.n.East }],
      ] as const) {
        const first = await run(who, code);
        const there = await run(who, code, { filters: chosen });
        // the rows below that node (the line of the totals is their sum until a node is chosen, §8.2b)
        expect(first.rows.length, `${who} ${code}`).toBeGreaterThan(0);
        expect(first.rows, `${who} ${code}`).toEqual(there.rows);
        // also with the figure of locations alone
        const alone = { columns: ['node', 'target_achievement_pct'], filters: { target_type: [types.km] } };
        expect((await post(who, code, alone)).status, `${who} ${code}`).toBe(200);
      }
    });

    /** Switches a module of the organization off while `work` runs. */
    const without = async (featureKey: string, work: () => Promise<void>) => {
      const key = { tenantId_featureKey: { tenantId: org.tenantId, featureKey } };
      const again = () =>
        h.owner.tenant.update({ where: { id: org.tenantId }, data: { entitlementVersion: { increment: 1 } } });
      await h.owner.tenantEntitlementOverride.upsert({
        where: key,
        create: { tenantId: org.tenantId, featureKey, enabled: false, reason: 'test' },
        update: { enabled: false },
      });
      await again();
      try {
        await work();
      } finally {
        await h.owner.tenantEntitlementOverride.delete({ where: key });
        await again();
      }
    };

    it('a module of the report that is off closes it for the data key and for all own keys alike', async () => {
      for (const [module, codes] of [
        ['visits', ['RPT-05', 'RPT-14', 'RPT-16', 'RPT-17']],
        ['customers', ['RPT-17']],
        ['targets', ['RPT-23']],
        ['attendance', ['RPT-05']],
      ] as const)
        await without(module, async () => {
          for (const who of ['data', 'admin']) {
            const list = (await get(who, '/reports')).body.data.reports as { code: string }[];
            for (const code of codes) {
              const label = `${module} off: ${who} ${code}`;
              expect(
                list.map((x) => x.code),
                label,
              ).not.toContain(code);
              for (const r of [await get(who, `/reports/${code}`), await post(who, code)])
                expect([r.status, r.body.error?.code, r.body.error?.details?.module], label).toEqual([
                  403,
                  'MODULE_NOT_ENABLED',
                  module,
                ]);
            }
          }
        });
    });

    it('the module of a figure must be on: its column is not offered, whoever asks', async () => {
      expect(await columns('data', 'RPT-14')).toContain('task_completion_pct');
      await without('tasks', async () => {
        for (const who of ['data', 'admin']) {
          expect(await columns(who, 'RPT-14'), who).not.toContain('task_completion_pct');
          const r = await run(who, 'RPT-14', { columns: ['person', 'task_completion_pct'] });
          expect(r.columns.map((c) => c.key)).toEqual(['person']);
          for (const x of r.rows) expect(Object.keys(x.cells)).toEqual(['person']);
        }
      });
    });

    it('never a figure from locations: the distance, a target of kilometres, a score with a component of them', async () => {
      const without = await run('data', 'RPT-14', { columns: ['person', 'distance_travelled'] });
      expect([without.columns.map((c) => c.key), without.hiddenFields]).toEqual([['person'], ['Distance']]);
      for (const x of without.rows) expect(Object.keys(x.cells)).toEqual(['person']);
      const asked = await post('data', 'RPT-14', { sort: { key: 'distance_travelled', dir: 'DESC' } });
      expect([asked.status, asked.body.error.details]).toEqual([
        403,
        { reason: 'FIELD_NOT_ALLOWED', field: 'distance_travelled' },
      ]);
      const km = { filters: { target_type: [types.km] } };
      const mine = await run('data', 'RPT-23', km);
      const full = await run('admin', 'RPT-23', km);
      expect(names(mine).sort()).toEqual(['Ann', 'East']);
      for (const name of ['Ann', 'East']) {
        for (const k of ['actual', 'gap', 'achievement_pct'])
          expect(at(row(mine, name), k), `${name} ${k}`).toBe('NOT_OPEN');
        expect(row(mine, name).cells.target).toBe(row(full, name).cells.target);
        expect(at(row(full, name), 'actual')).toBe('10.00');
      }
      // the same type as a column of the people's report
      const pct = { columns: ['person', 'completed_visits', 'target_achievement_pct'], sort: byName('RPT-14') };
      const [a, b] = [await run('data', 'RPT-14', { ...pct, ...km }), await run('admin', 'RPT-14', { ...pct, ...km })];
      expect(at(row(b, 'Ann'), 'target_achievement_pct')).toBe('40.00');
      expect(at(row(a, 'Ann'), 'target_achievement_pct')).toBe('NOT_OPEN');
      expect(at(a.totals, 'target_achievement_pct')).toBe('NOT_OPEN');
      expect(at(row(a, 'Ann'), 'completed_visits')).toBe('5.00');
      // by visits it is open
      const visits = { ...pct, filters: { target_type: [types.visits] } };
      expect(at(row(await run('data', 'RPT-14', visits), 'Ann'), 'target_achievement_pct')).toBe('50.00');

      // a score is open only when none of its components is closed
      const score = await h.owner.kpiDefinition.findFirstOrThrow({
        where: { tenantId: org.tenantId, code: 'productivity_score' },
      });
      const kept = await h.owner.kpiVersion.findMany({ where: { kpiId: score.id } });
      expect(kept.length).toBeGreaterThan(0);
      expect(await columns('data', 'RPT-14')).toContain('productivity_score');
      const formula = { kind: 'COMPOSITE', components: { visit_adherence_pct: 50, distance_travelled: 50 }, scale: 1 };
      for (const v of kept)
        await h.owner.kpiVersion.update({
          where: { id: v.id },
          data: { definition: { ...(v.definition as object), formula } },
        });
      try {
        expect(await columns('data', 'RPT-14')).not.toContain('productivity_score');
        expect(await columns('admin', 'RPT-14')).toContain('productivity_score');
        const r = await post('data', 'RPT-14', { sort: { key: 'productivity_score', dir: 'ASC' } });
        expect([r.status, r.body.error.details.reason]).toEqual([403, 'FIELD_NOT_ALLOWED']);
      } finally {
        for (const v of kept)
          await h.owner.kpiVersion.update({
            where: { id: v.id },
            data: { definition: v.definition as Prisma.InputJsonValue },
          });
      }
    });

    it('a figure of locations as the only one, with their key for a smaller scope: the report opens and says so', async () => {
      const km = { target_type: [types.km] };
      const area = org.f.nodes.area;
      const cases: [who: string, code: string, column: string, filters: object][] = [
        ['near', 'RPT-17', 'target_achievement_pct', km],
        ['near', 'RPT-17', 'target_achievement_pct', { ...km, territoryNodeId: area }],
        ['near', 'RPT-14', 'distance_travelled', { nodeId: org.n.West }],
        ['near', 'RPT-14', 'target_achievement_pct', { ...km, nodeId: org.n.West }],
        ['near', 'RPT-16', 'distance_travelled', { nodeId: org.n.Root }],
        ['self', 'RPT-14', 'distance_travelled', {}],
        ['self', 'RPT-14', 'distance_travelled', { nodeId: org.n.East }],
        ['self', 'RPT-16', 'distance_travelled', {}],
        ['self', 'RPT-16', 'distance_travelled', { nodeId: org.n.Root }],
        ['self', 'RPT-17', 'target_achievement_pct', km],
        ['self', 'RPT-17', 'target_achievement_pct', { ...km, territoryNodeId: area }],
      ];
      for (const [who, code, column, filters] of cases) {
        const label = `${who} ${code} ${JSON.stringify(filters)}`;
        const first = code === 'RPT-14' ? 'person' : 'node';
        const r = await run(who, code, { columns: [first, column], filters });
        // the same rows as with a figure beside it that is open to them, and never a value
        const beside = await run(who, code, {
          columns: [first, column, 'completed_visits'],
          filters,
          sort: byName(code),
        });
        expect(new Set(r.rows.map((x) => x.key)), label).toEqual(new Set(beside.rows.map((x) => x.key)));
        if (code !== 'RPT-17') expect(r.rows.length, label).toBeGreaterThan(0);
        for (const x of [...r.rows, r.totals])
          expect([x.cells[column], x.reasons?.[column]], label).toEqual([null, 'SCOPE']);
      }
      // sorted by it, and as a file
      const down = { sort: { key: 'distance_travelled', dir: 'DESC' }, columns: ['person', 'distance_travelled'] };
      const sorted = await run('near', 'RPT-14', { ...down, filters: { nodeId: org.n.West } });
      expect(names(sorted)).toEqual(['Bob']);
      // their own area still has its values, and a node outside the report stays unknown
      const mine = await run('near', 'RPT-14', { ...down, filters: { nodeId: org.n.East } });
      expect(at(row(mine, 'Ann'), 'distance_travelled')).toBe('10.00');
      expect((await post('east', 'RPT-14', { columns: ['person'], filters: { nodeId: org.n.West } })).status).toBe(404);
    });

    it('the screens of the figures, the targets and the builder stay closed', async () => {
      const ask = { period: WEEK, codes: ['completed_visits', 'visit_adherence_pct'] };
      const values = await send('data', '/kpis/values', ask);
      const closed = ask.codes.map((code) => ({ code, reason: 'PERMISSION' }));
      if (values.status === 200) expect(values.body.data).toMatchObject({ items: [], omitted: closed });
      else expect(values.status).toBe(404);
      const parts = await send('data', '/kpis/breakdown', { ...ask, by: 'PEOPLE' });
      if (parts.status === 200) expect(parts.body.data).toMatchObject({ rows: [], omitted: closed });
      else expect(parts.status).toBe(404);
      const targets = `/admin/targets/achievement?periodId=${org.f.periods.week}&periodKind=WEEK&nodeId=${org.n.East}`;
      expect((await get('data', targets)).status).toBe(403);
      expect((await get('admin', targets)).status).toBe(200);
      // the builder is open to this person, its data sets are not
      const sets = await get('data', '/reports/datasets');
      expect(sets.status).toBe(200);
      expect((sets.body.data.datasets as { key: string }[]).map((d) => d.key)).not.toContain('visit');
      const q = { dataset: 'visit', columns: [{ field: 'status' }] };
      expect((await send('data', '/reports/query', { query: q })).status).toBe(403);
      // and the tiles above the report are those of the screens
      const r = await post('data', 'RPT-14');
      expect(r.body.data.tiles ?? []).toEqual([]);
    });

    describe('somebody who sees only their own work', () => {
      it('RPT-14 has one row, their own (§2.8); RPT-16 and 17 are not in the list', async () => {
        const list = (await get('own', '/reports')).body.data.reports as { code: string }[];
        const codes = list.map((x) => x.code);
        expect(codes).toContain('RPT-14');
        expect(codes).not.toContain('RPT-16');
        expect(codes).not.toContain('RPT-17');
        for (const body of [{}, { columns: ['person'] }]) {
          const r = await run('own', 'RPT-14', body);
          expect(r.rows.map((x) => x.key)).toEqual([ids.own]);
          expect(r.pagination.total).toBe(1);
        }
        expect((await run('own', 'RPT-14', { q: 'Ann' })).rows).toEqual([]);
        expect((await post('own', 'RPT-14', { filters: { nodeId: org.n.East } })).status).toBe(404);
      });

      it('RPT-23: the target of the node they are placed at, closed as on the screen of the targets', async () => {
        const route = await get(
          'own',
          `/admin/targets/achievement?periodId=${org.f.periods.week}&periodKind=WEEK&nodeId=${org.n.East}`,
        );
        expect(route.status, JSON.stringify(route.body)).toBe(200);
        const item = (route.body.data.items as { typeCode: string; target: number; reason?: string }[]).find(
          (i) => i.typeCode === types.visits,
        )!;
        expect([item.target, item.reason]).toEqual([20, 'NOT_OPEN']);
        const r = await run('own', 'RPT-23', { filters: { target_type: [types.visits] } });
        expect(names(r)).toEqual(['East']);
        const shown = ['target', 'planned', 'actual', 'gap', 'achievement_pct'];
        expect(shown.map((k) => at(row(r, 'East'), k))).toEqual(['20.00', ...shown.slice(1).map(() => 'NOT_OPEN')]);
        // with a wider scope the plan is open: empty means that nothing is planned (kilometres need the key for locations)
        const wide = await run('data', 'RPT-23', { filters: { target_type: [types.km] } });
        expect(['planned', 'actual'].map((k) => at(row(wide, 'East'), k))).toEqual(['-', 'NOT_OPEN']);
      });
    });

    describe('files', () => {
      const LOST = 'EXPORT_SCOPE_CHANGED';
      const make = async (who: string, code: string, body: Body = {}) => {
        const r = await send(who, '/reports/exports', {
          source: { report: code },
          ...body,
          filters: { period: WEEK, ...body.filters },
          format: 'CSV',
          locale: 'en',
        });
        expect(r.status, JSON.stringify(r.body)).toBe(202);
        const id = r.body.data.id as string;
        await h.app.get(ExportRunner).drain();
        const job = await h.owner.exportJob.findUniqueOrThrow({ where: { id } });
        expect(`${who} ${code} ${job.status} ${job.reason} ${job.error}`).toBe(`${who} ${code} READY null null`);
        return { id, rows: job.rowCount };
      };
      const load = async (who: string, id: string) => {
        const r = await send(who, `/reports/exports/${id}/download`);
        return r.status === 200 ? 200 : (r.body.error?.code as string);
      };

      it.each([...FIGURES, 'RPT-23'])('%s: the rows of the screen, in the scope of the export key', async (code) => {
        const shown = await run('data', code);
        expect((await make('data', code)).rows).toBe(shown.pagination.total);
        if (code === 'RPT-17') return;
        // files of East only: those rows, not the ones of the screen
        const { rows } = await make('filer', code);
        const body = code === 'RPT-16' ? { filters: { nodeId: org.n.East } } : {};
        const east = await run('east', code, body);
        expect(rows).toBe(east.pagination.total);
        const screen = (await run('filer', code)).rows.map((x) => x.key);
        expect(screen).not.toEqual(east.rows.map((x) => x.key));
        expect(screen.length).toBeGreaterThanOrEqual(rows!);
      });

      it('a figure of locations as the only one: the file is made too, with the rows of the screen', async () => {
        for (const [code, body] of [
          ['RPT-17', { columns: ['node', 'target_achievement_pct'], filters: { target_type: [types.km] } }],
          ['RPT-16', { columns: ['node', 'distance_travelled'], filters: { nodeId: org.n.Root } }],
          ['RPT-14', { columns: ['person', 'distance_travelled'], filters: { nodeId: org.n.West } }],
        ] as const) {
          const asked = { ...body, columns: [...body.columns] };
          const made = await make('near', code, asked);
          expect(made.rows, code).toBe((await run('near', code, asked)).pagination.total);
          expect(await load('near', made.id), code).toBe(200);
        }
      });

      it('a file made with the data key closes when that key goes, also when the own keys stay', async () => {
        const made = [
          await make('loser', 'RPT-14'),
          await make('loser', 'RPT-16'),
          await make('loser', 'RPT-17'),
          await make('loser', 'RPT-23'),
        ];
        const list = await h.owner.exportJob.findMany({ where: { id: { in: made.map((x) => x.id) } } });
        for (const j of list) expect(JSON.stringify(j.definition)).toContain('@key:report.data.view');
        for (const x of made) expect(await load('loser', x.id)).toBe(200);
        const { back } = await drop('loser', 'report.data.view');
        try {
          for (const x of made) expect(await load('loser', x.id)).toBe(LOST);
          // the report itself is still open to them, and so is a file made now
          const again = await make('loser', 'RPT-14');
          expect(await load('loser', again.id)).toBe(200);
        } finally {
          await back();
        }
      });

      // closes the week: keep it last
      it('a closed week and a person without a place: the row is live, the total stays closed, and both answers say so', async () => {
        const { tenantId } = org;
        const loose = ids.data!; // placed nowhere
        const day = { tenantId, userId: loose, date: new Date(`${MON}T00:00:00Z`) };
        await h.owner.kpiDailyFact.deleteMany({ where: day });
        await h.owner.kpiDailyFact.create({ data: { ...day, edition: 'LIVE', completedVisits: 1 } });
        const body = { columns: ['person', 'completed_visits'], sort: byName('RPT-14') };
        const live = await run('data', 'RPT-14', body);
        const total = Number(live.totals.cells.completed_visits);
        expect(at(row(live, 'Data data'), 'completed_visits')).toBe('1.00');
        await h.owner.$executeRaw`
        INSERT INTO kpi_daily_facts
        SELECT (jsonb_populate_record(f, jsonb_build_object('edition', 'CLOSED', 'tracking_gaps', NULL, 'org_path', COALESCE((
                 SELECT jsonb_agg(x.ancestor_id ORDER BY x.depth DESC) FROM hierarchy_closure_history x
                  WHERE x.tenant_id = f.tenant_id AND x.tree_key = 'ORG_REPORTING' AND x.descendant_id = f.org_node_id
                    AND x.valid_from <= f.date AND (x.valid_to IS NULL OR x.valid_to > f.date)), '[]'::jsonb)))).*
          FROM kpi_daily_facts f
         WHERE f.tenant_id = ${tenantId}::uuid AND f.edition = 'LIVE'
           AND f.date BETWEEN ${WEEK.from}::date AND ${WEEK.to}::date`;
        await h.owner.planningPeriod.update({
          where: { id: org.f.periods.week },
          data: { status: 'CLOSED', closedAt: new Date(FIX.now) },
        });
        const closed = await run('data', 'RPT-14', body);
        expect(Number(closed.totals.cells.completed_visits)).toBe(total);
        expect(closed.totals.changedSinceClosure).toBeUndefined();
        const before = await make('data', 'RPT-14', body);
        // two more visits of the week arrive late
        await h.owner.kpiDailyFact.updateMany({ where: { ...day, edition: 'LIVE' }, data: { completedVisits: 3 } });
        const late = await run('data', 'RPT-14', body);
        expect(at(row(late, 'Data data'), 'completed_visits')).toBe('3.00');
        expect(Number(late.totals.cells.completed_visits)).toBe(total);
        expect(late.totals.changedSinceClosure).toBe(true);
        const after = await make('data', 'RPT-14', body);
        const says = async (id: string) =>
          JSON.stringify((await h.owner.exportJob.findUniqueOrThrow({ where: { id } })).definition).includes(
            'The totals are those of the closed week',
          );
        expect([await says(before.id), await says(after.id)]).toEqual([false, true]);
      });
    });
  },
);
