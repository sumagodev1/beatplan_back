import { NAVIGATION, PERMISSION_GATES } from '../../prisma/seed-rbac.js';
import { buildNavigation, type NavRow, splitMobile } from './navigation.js';

const row = (key: string, o: Partial<NavRow> = {}): NavRow => ({
  key,
  parentKey: null,
  labels: { en: key },
  icon: null,
  route: `/${key}`,
  order: 0,
  permissionKeys: [],
  moduleKey: null,
  ...o,
});

describe('navigation filter', () => {
  const rows = [
    row('group', { route: null, order: 1 }),
    row('a', { parentKey: 'group', permissionKeys: ['x.y.z', 'p.q.r'], order: 2 }),
    row('b', { parentKey: 'group', permissionKeys: ['nope.no.no'], order: 1 }),
    row('empty', { route: null, order: 2 }),
    row('hidden', { parentKey: 'empty', moduleKey: 'gps_tracking' }),
    row('open', { order: 3 }),
  ];
  it('any-of permissions, modules, nesting, order, empty groups dropped', () => {
    const r = buildNavigation(rows, new Set(['p.q.r']), new Set(['visits']));
    expect(r.map((i) => i.key)).toEqual(['group', 'open']);
    expect(r[0]!.children.map((i) => i.key)).toEqual(['a']);
    const withModule = buildNavigation(rows, new Set(), new Set(['gps_tracking']));
    expect(withModule.map((i) => i.key)).toEqual(['empty', 'open']);
  });
  it('mobile keeps 4 tabs, extra go to the drawer first', () => {
    const items = buildNavigation(
      ['t1', 't2', 't3', 't4', 't5'].map((k, i) => row(k, { order: i })),
      new Set(),
      new Set(),
    );
    const m = splitMobile(items, [items[0]!], 4);
    expect(m.tabs.map((i) => i.key)).toEqual(['t1', 't2', 't3', 't4']);
    expect(m.drawer.map((i) => i.key)).toEqual(['t5', 't1']);
  });
  it('seed: Field Employee (MOBILE keys only) sees Today, Outlets and Attendance via the any-of sets (§11)', () => {
    const field = new Set([
      'portal.mobile.access',
      'att.record.mark',
      'visit.record.create',
      'visit.unplanned.create',
      'customer.field.create',
      'task.record.execute',
      'exp.claim.submit',
    ]);
    const mods = new Set(['visits', 'customers', 'attendance']);
    const rowsOf = (surface: string) =>
      NAVIGATION.filter((n) => n.surface === surface).map((n, i) =>
        row(n.key, {
          parentKey: n.parent ?? null,
          route: n.route ?? null,
          permissionKeys: n.gate ? PERMISSION_GATES.find((g) => g.key === n.gate)!.anyOf : (n.perms ?? []),
          moduleKey: n.module ?? null,
          order: i,
        }),
      );
    expect(buildNavigation(rowsOf('MOBILE_TAB'), field, mods).map((i) => i.key)).toEqual([
      'home',
      'today',
      'outlets',
      'sync',
    ]);
    expect(buildNavigation(rowsOf('MOBILE_DRAWER'), field, mods).map((i) => i.key)).toContain('attendance');
    expect(buildNavigation(rowsOf('MOBILE_TAB'), field, new Set()).map((i) => i.key)).toEqual(['home', 'sync']);
  });
});
