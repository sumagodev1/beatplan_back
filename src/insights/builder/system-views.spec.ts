import { describe, expect, it } from 'vitest';
import { ReportQuery } from '../../contracts/builder.js';
import { SHIPPED_TERMS, type Terms } from '../../masters/term-text.js';
import { CORE_DATASETS } from './datasets/core.js';
import { SYSTEM_PREFIX, SYSTEM_VIEWS, viewName } from './system-views.js';

describe('system views (§1.3, §5.4)', () => {
  it('are the five views of §1.3, each a valid query on a core dataset with known fields', () => {
    expect(SYSTEM_VIEWS.map((v) => v.query.dataset)).toEqual([
      'attendance_correction',
      'plan',
      'customer',
      'geofence_event',
      'expense_claim',
    ]);
    for (const v of SYSTEM_VIEWS) {
      const q = ReportQuery.parse(v.query);
      const d = CORE_DATASETS.find((x) => x.key === q.dataset)!;
      const keys = new Set(d.fields.map((f) => f.key));
      const used = [...q.columns.map((c) => c.field), ...q.filters.map((f) => f.field), ...q.sort.map((s) => s.by)];
      expect(
        used.filter((k) => !keys.has(k)),
        v.key,
      ).toEqual([]);
      // no field that needs more than the dataset's own keys (a dataset of locations needs them already): everybody who
      // opens the dataset sees every column
      const own = (f: (typeof d.fields)[number]) => d.location === true && f.sensitivity === 'LOCATION';
      const extra = d.fields.filter(
        (f) => used.includes(f.key) && !own(f) && (f.requires?.length || f.sensitivity !== 'NONE'),
      );
      expect(
        extra.map((f) => f.key),
        v.key,
      ).toEqual([]);
      expect(Object.keys(v.labels).sort()).toEqual(['en', 'hi', 'mr']);
    }
  });

  it('show their label in the person’s language; other views keep their own name', () => {
    const plain: Terms = (key, l) => SHIPPED_TERMS[key]![l as 'en'];
    expect(viewName({ name: `${SYSTEM_PREFIX}corrections`, isSystem: true }, 'mr', plain)).toBe(
      'राहिलेल्या पंचच्या दुरुस्त्या',
    );
    expect(viewName({ name: `${SYSTEM_PREFIX}corrections`, isSystem: true }, 'xx', plain)).toBe(
      'Missed-punch corrections',
    );
    expect(viewName({ name: `${SYSTEM_PREFIX}corrections`, isSystem: false }, 'en', plain)).toBe('system:corrections');
  });
});
