import { NAVIGATION, PERMISSION_GATES } from '../../prisma/seed-rbac.js';
import { buildNavigation, holdsKey, type NavRow, splitMobile } from './navigation.js';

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
  it('a gated item with an empty any-of set is hidden (deny, consistent with sync); an ungated empty item stays open', () => {
    const rs = [
      row('gated-empty', { gateKey: 'mobile.unknown', permissionKeys: [] }),
      row('gated-ok', { gateKey: 'mobile.visits', permissionKeys: ['visit.record.view'] }),
      row('gated-no', { gateKey: 'mobile.visits', permissionKeys: ['visit.record.view'] }),
      row('open', { permissionKeys: [] }),
    ];
    rs[2]!.permissionKeys = ['att.record.view'];
    const all = new Set(['visit.record.view', 'customer.record.view']);
    expect(buildNavigation(rs, all, new Set()).map((i) => i.key)).toEqual(['gated-ok', 'open']);
    // a holder of every permission still never passes an empty gate
    expect(buildNavigation([rs[0]!], new Set(['visit.record.view', 'att.record.view']), new Set())).toEqual([]);
  });
  it('mobile keeps 4 tabs, extra go to the drawer first', () => {
    const items = buildNavigation(
      ['t1', 't2', 't3', 't4', 't5'].map((k, i) => row(k, { order: i })),
      new Set(),
      new Set(),
    );
    const m = splitMobile(items, [items[0]!], 4);
    expect(m.tabs.map((i) => i.key)).toEqual(['t1', 't2', 't3', 't4']);
    // Phase 10: a drawer item with the key of a shown tab is dropped (no duplicate)
    expect(m.drawer.map((i) => i.key)).toEqual(['t5']);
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
          gateKey: n.gate ?? null,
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

  // ── Phase 10 (PHASE10_CONTRACT §7.1) ──
  const seedRows = (surface: string) =>
    NAVIGATION.filter((n) => n.surface === surface).map((n, i) =>
      row(n.key, {
        parentKey: n.parent ?? null,
        route: n.route ?? null,
        permissionKeys: n.gate ? PERMISSION_GATES.find((g) => g.key === n.gate)!.anyOf : (n.perms ?? []),
        gateKey: n.gate ?? null,
        moduleKey: n.module ?? null,
        pinned: n.pinned ?? false,
        order: i,
      }),
    );
  const allModules = new Set([
    'visits',
    'customers',
    'attendance',
    'approvals',
    'tasks',
    'expenses',
    'dynamic_entities',
    'beat_planning',
    'gps_tracking',
    'targets',
  ]);
  it('Phase 10: pinned tabs keep their slot; free tabs fill the rest in order; overflow + duplicates leave the drawer', () => {
    const items = buildNavigation(
      [
        row('home', { order: 1, pinned: true }),
        row('a', { order: 2 }),
        row('b', { order: 3 }),
        row('c', { order: 4 }),
        row('d', { order: 5 }),
        row('sync', { order: 6, pinned: true }),
      ],
      new Set(),
      new Set(),
    );
    expect(items[0]!.pinned).toBe(true);
    expect(items[1]!).not.toHaveProperty('pinned');
    const drawer = buildNavigation([row('b', { order: 1 }), row('x', { order: 2 })], new Set(), new Set());
    const m = splitMobile(items, drawer, 4);
    expect(m.tabs.map((i) => i.key)).toEqual(['home', 'a', 'b', 'sync']);
    expect(m.drawer.map((i) => i.key)).toEqual(['c', 'd', 'x']);
    // more pinned items than slots: the first ones by order win
    expect(splitMobile(items, [], 1).tabs.map((i) => i.key)).toEqual(['home']);
  });
  it('Phase 10: a `*` key matches one key segment of a held permission (entity.*.view)', () => {
    expect(holdsKey(new Set(['entity.asset.view']), 'entity.*.view')).toBe(true);
    expect(holdsKey(new Set(['entity.asset.create']), 'entity.*.view')).toBe(false);
    expect(holdsKey(new Set(['entity.a.b.view']), 'entity.*.view')).toBe(false);
    expect(holdsKey(new Set(['xentity.asset.view']), 'entity.*.view')).toBe(false);
    expect(holdsKey(new Set(['visit.record.view']), 'visit.record.view')).toBe(true);
  });
  it('Phase 10 seed: field user Home · Today · Outlets · Sync; manager Home · Team · Approvals · Sync (Today / Outlets overflow)', () => {
    const field = new Set([
      'portal.mobile.access',
      'att.record.mark',
      'visit.record.create',
      'visit.unplanned.create',
      'customer.field.create',
      'task.record.execute',
      'exp.claim.submit',
    ]);
    const tabs = (p: Set<string>) => buildNavigation(seedRows('MOBILE_TAB'), p, allModules);
    const drawer = (p: Set<string>) => buildNavigation(seedRows('MOBILE_DRAWER'), p, allModules);
    const f = splitMobile(tabs(field), drawer(field), 4);
    expect(f.tabs.map((i) => i.key)).toEqual(['home', 'today', 'outlets', 'sync']);
    const fd = f.drawer.map((i) => i.key);
    for (const k of ['tasks', 'expenses', 'leave', 'map', 'activity', 'permissions', 'settings'])
      expect(fd).toContain(k);
    for (const k of ['team-exceptions', 'team-tasks', 'records', 'forms', 'approvals']) expect(fd).not.toContain(k);
    const manager = new Set([
      ...field,
      'gps.live.view',
      'att.record.view',
      'visit.record.view',
      'approval.inbox.view',
      'exception.record.view',
      'task.record.create',
      'form.submission.create',
      'entity.asset.view',
    ]);
    const m = splitMobile(tabs(manager), drawer(manager), 4);
    expect(m.tabs.map((i) => i.key)).toEqual(['home', 'team', 'approvals', 'sync']);
    const md = m.drawer.map((i) => i.key);
    expect(md.slice(0, 2)).toEqual(['today', 'outlets']);
    for (const k of ['team-exceptions', 'team-tasks', 'records', 'forms']) expect(md).toContain(k);
    expect(md.filter((k) => k === 'approvals')).toHaveLength(0); // the tab, not a second drawer item
    // records needs the entities module
    const noEntities = new Set([...allModules].filter((x) => x !== 'dynamic_entities'));
    expect(buildNavigation(seedRows('MOBILE_DRAWER'), manager, noEntities).map((i) => i.key)).not.toContain('records');
  });
});
