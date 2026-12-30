import { PERM } from '../../rbac/permission-keys.js';
import { KEY_MODULE, WIDGET_CATALOGUE } from '../widgets/catalogue.js';
import { filtersOf, openingKeys, type ShowContext, shows, type WidgetRow } from './store.js';

const row = (widget: WidgetRow['widget']) =>
  ({ widget, enabled: true, config: {}, extraPermissions: [], surface: 'BOTH' }) as unknown as WidgetRow;
const viewer = (permissions: string[], modules: string[]) => ({
  permissions: new Set(permissions),
  modules: new Set(modules),
});

describe('what opens a card', () => {
  it('a key of `anyOf` opens nothing when its module is off', () => {
    const c = (modules: string[], keys: string[] = [PERM.attendanceView]) =>
      ({ viewer: viewer(keys, modules), surfaces: ['x'], kpis: [], today: '2027-01-11' }) as unknown as ShowContext;
    expect(shows(row('team_live'), c(['attendance']))).toBe(true);
    expect(shows(row('team_live'), c(['visits']))).toBe(false);
    expect(openingKeys(row('ranking'), c([]).viewer)).toEqual([]);
    expect(openingKeys(row('ranking'), c(['attendance']).viewer)).toEqual([PERM.attendanceView]);
    expect(openingKeys(row('ranking'), c([], [PERM.attendanceView, PERM.employeeView]).viewer)).toEqual([
      PERM.employeeView,
    ]);
  });

  it('every key of an `anyOf` has its module written down', () => {
    const keys = Object.values(WIDGET_CATALOGUE).flatMap((e) => e.anyOf ?? []);
    expect(keys.filter((k) => KEY_MODULE[k] === undefined)).toEqual([]);
  });

  it('customers are a filter only for somebody who may see customers', () => {
    const of = (keys: string[], modules: string[]) =>
      filtersOf(row('visits_today'), viewer(keys, modules)).includes('customerId');
    expect(of([PERM.visitView, PERM.customerView], ['visits', 'customers'])).toBe(true);
    expect(of([PERM.visitView], ['visits', 'customers'])).toBe(false);
    expect(of([PERM.visitView, PERM.customerView], ['visits'])).toBe(false);
  });
});
