import { describe, expect, it } from 'vitest';
import { RequestContext } from '../../common/context/request-context.js';
import type { DataScope } from '../../generated/prisma/client.js';
import { columnOpen, columnSets, refuseReport, reportSets } from './report-access.js';

const viewer = (keys: string[], modules = ['attendance']) => ({
  permissions: new Set(keys),
  modules: new Set(modules),
});
const def = {
  module: 'attendance',
  viewModules: ['attendance'],
  viewKeys: ['att.record.view'],
  openWithDataView: true,
  exportKeys: ['att.record.export'],
};
const S = 'report.standard.view';
const DATA = 'report.data.view';

describe('who opens a report', () => {
  it('needs report.standard.view and every view key', () => {
    expect(reportSets(def, viewer([S, 'att.record.view']), 'VIEW').sets).toEqual([[S, 'att.record.view']]);
    expect(reportSets(def, viewer([S]), 'VIEW').refusal).toEqual({ missing: ['att.record.view'] });
    expect(reportSets(def, viewer(['att.record.view', DATA]), 'VIEW').refusal).toEqual({ missing: [S] });
  });

  it('report.data.view stands for the view keys only when the report allows it; both ways count', () => {
    expect(reportSets(def, viewer([S, DATA]), 'VIEW').sets).toEqual([[S, DATA]]);
    expect(reportSets(def, viewer([S, DATA, 'att.record.view']), 'VIEW').sets).toHaveLength(2);
    expect(reportSets({ ...def, openWithDataView: false }, viewer([S, DATA]), 'VIEW').refusal).toEqual({
      missing: ['att.record.view'],
    });
  });

  it('a file needs the keys of the export in every way that opens the report', () => {
    const X = ['report.export.run', 'att.record.export'];
    const sets = (keys: string[]) => reportSets(def, viewer(keys), 'EXPORT');
    expect(sets([S, 'att.record.view', DATA, ...X]).sets).toEqual([
      [S, 'att.record.view', ...X],
      [S, DATA, ...X],
    ]);
    for (const k of X) {
      const r = sets([S, 'att.record.view', DATA, ...X.filter((x) => x !== k)]);
      expect([r.sets, r.refusal]).toEqual([[], { missing: [k] }]);
    }
  });

  it('rows that are nodes of a tree need an opening whose every grant opens nodes of that tree (§4.1)', () => {
    const keys = [S, 'att.record.view'];
    const as = (scopes: Record<string, DataScope>, tree: string) =>
      RequestContext.run(
        {
          requestId: 'r',
          scopes: new Map(Object.entries(scopes).map(([k, scope]) => [k, { scope, maxDepth: null }])),
        },
        () => reportSets(def, viewer(keys), 'VIEW', tree),
      );
    const both = (scope: DataScope) => ({ [S]: scope, 'att.record.view': scope });
    expect(as(both('ORG'), 'ORG_REPORTING').sets).toEqual([keys]);
    expect(as(both('REPORTING_SUBTREE'), 'ORG_REPORTING').sets).toEqual([keys]);
    expect(as(both('TERRITORY_SUBTREE'), 'TERRITORY').sets).toEqual([keys]);
    // ORG on one key and the tree's own subtree on the other: the subtree is the opening, still of this tree
    expect(as({ [S]: 'ORG', 'att.record.view': 'TERRITORY_SUBTREE' }, 'TERRITORY').sets).toEqual([keys]);
    for (const [scopes, tree] of [
      [both('TERRITORY_SUBTREE'), 'ORG_REPORTING'],
      [both('REPORTING_SUBTREE'), 'TERRITORY'],
      [both('OWN'), 'ORG_REPORTING'],
      // one key of each tree: figureNodeSql opens no node of either
      [{ [S]: 'REPORTING_SUBTREE', 'att.record.view': 'TERRITORY_SUBTREE' }, 'ORG_REPORTING'],
      [{ [S]: 'REPORTING_SUBTREE', 'att.record.view': 'TERRITORY_SUBTREE' }, 'TERRITORY'],
    ] as const) {
      const r = as(scopes, tree);
      expect([r.sets, r.refusal], JSON.stringify(scopes)).toEqual([[], { tree }]);
      expect(refuseReport(r.refusal!)).toMatchObject({ code: 'FORBIDDEN', details: { tree } });
    }
    // a missing key is said first, and a report without node rows has no such rule
    expect(as(both('OWN'), 'ORG_REPORTING').refusal).toEqual({ tree: 'ORG_REPORTING' });
    expect(reportSets(def, viewer([S]), 'VIEW', 'TERRITORY').refusal).toEqual({ missing: ['att.record.view'] });
    expect(RequestContext.run({ requestId: 'r' }, () => reportSets(def, viewer(keys), 'VIEW').sets)).toEqual([keys]);
  });

  it('a module that is off is named before any key', () => {
    const r = reportSets(def, viewer([S], []), 'VIEW');
    expect(refuseReport(r.refusal!)).toMatchObject({ code: 'MODULE_NOT_ENABLED', details: { module: 'attendance' } });
  });

  it('the module of a view key that is off closes the report for everybody, also with report.data.view (P11-B206)', () => {
    const two = { ...def, module: 'customers', viewModules: ['customers', 'visits'], viewKeys: ['a', 'b'] };
    for (const keys of [
      [S, 'a', 'b'],
      [S, 'a'],
      [S, DATA],
    ]) {
      const r = reportSets(two, viewer(keys, ['customers']), 'VIEW');
      expect(r).toEqual({ sets: [], refusal: { module: 'visits' } });
    }
    expect(reportSets(two, viewer([S, DATA], ['customers', 'visits']), 'VIEW').sets).toEqual([[S, DATA]]);
  });

  it('a column with keys or a module of its own needs them, whatever opened the report', () => {
    const c = {
      key: 'distance',
      labels: { en: 'x' },
      type: 'DISTANCE' as const,
      requires: ['gps.timeline.view'],
      module: 'gps_tracking',
    };
    expect(columnOpen(c, viewer([S, DATA], ['gps_tracking']))).toBe(false);
    expect(columnOpen(c, viewer(['gps.timeline.view'], []))).toBe(false);
    expect(columnOpen(c, viewer(['gps.timeline.view'], ['gps_tracking']))).toBe(true);
    // only where the column says so does the key for all reports take their place, and never that of the module
    const VISIT = 'visit.record.view';
    const open = { ...c, key: 'visits', requires: [VISIT], module: 'visits', byDataView: true as const };
    expect(columnOpen(open, viewer([S, DATA], ['visits']))).toBe(true);
    expect(columnOpen(open, viewer([S, DATA], []))).toBe(false);
    expect(columnOpen(open, viewer([S], ['visits']))).toBe(false);
    expect(columnSets(open, viewer([DATA, VISIT]))).toEqual([[VISIT], [DATA]]);
  });

  it('nothing takes the place of the key for locations, also where the key for all reports opens a column (P11-B204)', () => {
    const c = {
      key: 'score',
      labels: { en: 'x' },
      type: 'NUMBER' as const,
      requires: ['visit.record.view', 'gps.timeline.view'],
      byDataView: true as const,
    };
    expect(columnOpen(c, viewer([S, DATA]))).toBe(false);
    expect(columnOpen(c, viewer([S, DATA, 'visit.record.view']))).toBe(false);
    expect(columnSets(c, viewer([DATA, 'gps.timeline.view']))).toEqual([[DATA, 'gps.timeline.view']]);
  });
});
