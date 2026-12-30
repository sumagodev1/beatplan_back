import { describe, expect, it } from 'vitest';
import { columnOpen, columnSets, refuseReport, reportSets } from './report-access.js';

const viewer = (keys: string[], modules = ['attendance']) => ({
  permissions: new Set(keys),
  modules: new Set(modules),
});
const def = {
  module: 'attendance',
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

  it('a module that is off is named before any key', () => {
    const r = reportSets(def, viewer([S], []), 'VIEW');
    expect(refuseReport(r.refusal!)).toMatchObject({ code: 'MODULE_NOT_ENABLED', details: { module: 'attendance' } });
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
    const open = { ...c, byDataView: true as const };
    expect(columnOpen(open, viewer([S, DATA], ['gps_tracking']))).toBe(true);
    expect(columnOpen(open, viewer([S, DATA], []))).toBe(false);
    expect(columnOpen(open, viewer([S], ['gps_tracking']))).toBe(false);
    expect(columnSets(open, viewer([DATA, 'gps.timeline.view']))).toEqual([['gps.timeline.view'], [DATA]]);
  });
});
