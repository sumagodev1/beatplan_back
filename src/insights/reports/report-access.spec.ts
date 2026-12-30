import { describe, expect, it } from 'vitest';
import { columnOpen, refuseReport, reportSets } from './report-access.js';

const viewer = (keys: string[], modules = ['attendance']) => ({
  permissions: new Set(keys),
  modules: new Set(modules),
});
const def = { module: 'attendance', viewKeys: ['att.record.view'], openWithDataView: true };
const S = 'report.standard.view';
const DATA = 'report.data.view';

describe('who opens a report', () => {
  it('needs report.standard.view and every view key', () => {
    expect(reportSets(def, viewer([S, 'att.record.view'])).sets).toEqual([[S, 'att.record.view']]);
    expect(reportSets(def, viewer([S])).refusal).toEqual({ missing: ['att.record.view'] });
    expect(reportSets(def, viewer(['att.record.view', DATA])).refusal).toEqual({ missing: [S] });
  });

  it('report.data.view stands for the view keys only when the report allows it; both ways count', () => {
    expect(reportSets(def, viewer([S, DATA])).sets).toEqual([[S, DATA]]);
    expect(reportSets(def, viewer([S, DATA, 'att.record.view'])).sets).toHaveLength(2);
    expect(reportSets({ ...def, openWithDataView: false }, viewer([S, DATA])).refusal).toEqual({
      missing: ['att.record.view'],
    });
  });

  it('a module that is off is named before any key', () => {
    const r = reportSets(def, viewer([S], []));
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
  });
});
