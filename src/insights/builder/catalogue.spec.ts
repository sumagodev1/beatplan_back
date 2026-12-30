import { describe, expect, it } from 'vitest';
import { FIELD_SENSITIVITIES } from '../../contracts/builder.js';
import { Prisma } from '../../generated/prisma/client.js';
import { PERM } from '../../rbac/permission-keys.js';
import { aggregatesOf, operatorsOf } from './builder-types.js';
import { datasetOpen, fieldOpen, recordDataset } from './catalogue.js';
import { CORE_DATASETS } from './datasets/core.js';
import { customFields } from './datasets/custom.js';

const ctx = {
  tenantId: '00000000-0000-0000-0000-000000000001',
  today: '2027-01-15',
  timezone: 'Asia/Kolkata',
  weekStart: 1,
};
const viewer = (keys: string[], modules: string[] = ['report_builder', 'visits', 'gps_tracking', 'customers']) => ({
  permissions: new Set(keys),
  modules: new Set(modules),
});

describe('builder catalogue: registry (§5.2)', () => {
  const datasets = [
    ...CORE_DATASETS,
    recordDataset(
      'site',
      { en: 'Sites' },
      {
        schema: {
          schemaVersion: 1,
          fields: [
            { key: 'area', type: 'number' },
            { key: 'where', type: 'geo' },
          ],
        },
        searchFields: [],
        listColumns: [],
        relations: [],
        ownerMode: 'CREATOR',
        nodeTreeKey: 'TERRITORY',
        workflowKey: 'site_flow',
      },
    ),
  ];

  it('offers every core dataset of the contract', () => {
    expect(CORE_DATASETS.map((d) => d.key).sort()).toEqual(
      [
        'approval_request',
        'attendance_correction',
        'attendance_day',
        'beat',
        'carry_forward',
        'customer',
        'employee',
        'expense_claim',
        'expense_item',
        'geofence_event',
        'issue',
        'leave_request',
        'plan',
        'plan_item',
        'target',
        'task',
        'visit',
      ].sort(),
    );
  });

  for (const d of datasets)
    describe(d.key, () => {
      it('every field says its sensitivity, and the keys it needs for it', () => {
        for (const f of d.fields) {
          expect(FIELD_SENSITIVITIES, `${d.key}.${f.key}`).toContain(f.sensitivity);
          if (f.sensitivity === 'LOCATION') expect(f.requires, `${d.key}.${f.key}`).toContain(PERM.gpsTimelineView);
          if (f.sensitivity === 'CONTACT' || f.sensitivity === 'RESTRICTED')
            expect(f.requires?.length, `${d.key}.${f.key}`).toBeGreaterThan(0);
          if (d.location) expect(f.sensitivity, `${d.key}.${f.key}`).toBe('LOCATION');
        }
      });
      it('has unique field keys, its date fields are dates, its SQL is built from code', () => {
        const keys = d.fields.map((f) => f.key);
        expect(new Set(keys).size).toBe(keys.length);
        for (const k of d.dateFields) {
          const f = d.fields.find((x) => x.key === k);
          expect(f && (f.type === 'date' || f.type === 'datetime'), `${d.key}.${k}`).toBe(true);
        }
        const s = Prisma.sql`s`;
        for (const f of d.fields) expect(f.sql(s, ctx)).toBeInstanceOf(Prisma.Sql);
        expect(d.source(ctx).sql).toContain('__key');
        // the organization is a parameter of the source
        expect(d.source(ctx).values).toContain(ctx.tenantId);
      });
      it('offers operators and aggregates for every field', () => {
        for (const f of d.fields) {
          expect(operatorsOf(f.type).length).toBeGreaterThan(0);
          expect(aggregatesOf(f)).toContain('COUNT');
        }
      });
    });

  it('P11-C70: distance and radius result of a visit are NONE, its check-in position LOCATION', () => {
    const visit = CORE_DATASETS.find((d) => d.key === 'visit')!;
    const of = (k: string) => visit.fields.find((f) => f.key === k)!.sensitivity;
    expect(of('check_in_distance_m')).toBe('NONE');
    expect(of('radius_result')).toBe('NONE');
    expect(of('check_in_lat')).toBe('LOCATION');
    expect(of('check_in_accuracy_m')).toBe('LOCATION');
  });

  it('phone and e-mail are CONTACT with the view key of their record', () => {
    const c = CORE_DATASETS.find((d) => d.key === 'customer')!;
    const e = CORE_DATASETS.find((d) => d.key === 'employee')!;
    for (const [d, k, key] of [
      [c, 'phone', PERM.customerView],
      [c, 'email', PERM.customerView],
      [e, 'mobile', PERM.employeeView],
      [e, 'email', PERM.employeeView],
    ] as const) {
      const f = d.fields.find((x) => x.key === k)!;
      expect(f.sensitivity).toBe('CONTACT');
      expect(f.requires).toContain(key);
      expect(f.personal).toBe(true);
    }
  });

  it('a field without its key or module is not open; a dataset needs the builder, its module and its keys', () => {
    const visit = CORE_DATASETS.find((d) => d.key === 'visit')!;
    const lat = visit.fields.find((f) => f.key === 'check_in_lat')!;
    expect(fieldOpen(lat, viewer([PERM.visitView]))).toBe(false);
    expect(fieldOpen(lat, viewer([PERM.visitView, PERM.gpsTimelineView]))).toBe(true);
    expect(fieldOpen(lat, viewer([PERM.visitView, PERM.gpsTimelineView], ['report_builder', 'visits']))).toBe(false);
    const open = viewer([PERM.reportBuilderUse, PERM.visitView]);
    expect(datasetOpen(visit, open, PERM.reportBuilderUse)).toBe(true);
    expect(datasetOpen(visit, viewer([PERM.reportBuilderUse]), PERM.reportBuilderUse)).toBe(false);
    expect(datasetOpen(visit, viewer([PERM.reportBuilderUse, PERM.visitView], ['visits']), PERM.reportBuilderUse)).toBe(
      false,
    );
    // report.data.view never opens the builder nor a dataset
    expect(datasetOpen(visit, viewer([PERM.reportDataView, PERM.visitView]), PERM.reportBuilderUse)).toBe(false);
    const geo = CORE_DATASETS.find((d) => d.key === 'geofence_event')!;
    expect(datasetOpen(geo, viewer([PERM.reportBuilderUse, PERM.geofenceView]), PERM.reportBuilderUse)).toBe(false);
  });

  it('custom fields: sensitive ones need their permission, geo is LOCATION, files are not offered', () => {
    const fields = customFields(
      [
        { key: 'note', type: 'text' },
        { key: 'secret', type: 'text', sensitive: true } as never,
        { key: 'salary', type: 'currency', sensitive: true, permission: 'custom.salary.view' } as never,
        { key: 'pic', type: 'photo' },
        { key: 'sig', type: 'signature' },
        { key: 'spot', type: 'geo' },
        { key: 'grade', type: 'dropdown', options: 'master:grade' },
        { key: 'size', type: 'radio', options: [{ value: 'S' }, { value: 'L', labels: { en: 'Large' } }] },
      ],
      'custom.',
    );
    const by = new Map(fields.map((f) => [f.key, f]));
    expect([...by.keys()].sort()).toEqual(
      ['custom.grade', 'custom.note', 'custom.salary', 'custom.size', 'custom.spot.lat', 'custom.spot.lng'].sort(),
    );
    expect(by.get('custom.salary')).toMatchObject({ sensitivity: 'RESTRICTED', requires: ['custom.salary.view'] });
    expect(by.get('custom.spot.lat')!.sensitivity).toBe('LOCATION');
    expect(by.get('custom.grade')).toMatchObject({ type: 'master', list: 'grade' });
    expect(by.get('custom.size')!.values!.map((v) => v.code)).toEqual(['S', 'L']);
    expect(by.get('custom.note')!.personal).toBe(true);
    // the key of a custom field is a parameter, never a name in the SQL
    const sql = by.get('custom.note')!.sql(Prisma.sql`s`, ctx);
    expect(sql.sql).not.toContain('note');
    expect(sql.values).toContain('note');
  });
});
