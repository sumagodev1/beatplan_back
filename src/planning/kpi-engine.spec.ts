import { describe, expect, it } from 'vitest';
import { KPI_CATALOGUE } from './planning-defaults.js';
import { KpiEngine } from './kpi-engine.js';

const e = new KpiEngine();
const def = (code: string) => {
  const k = KPI_CATALOGUE.find((x) => x.code === code)!;
  return { ...k, labels: k.labels as Record<string, string> };
};
const m = {
  completed_visits: 8,
  completed_planned_visits: 6,
  unplanned_visits: 2,
  productive_visits: 5,
  customers_visited: 7,
  planned_visits: 10,
  customers_planned: 9,
  missed_visits: 1,
  pending_visits: 2,
  carry_forward_count: 3,
  planned_activities: 4,
  activities_done: 1,
  customers_in_scope: 20,
  new_customers: 2,
  'outcome:ORDER': 4,
  'field:orderValue': 12500.5,
};

describe('KPI engine values from the catalogue definitions (I.7.1)', () => {
  it('counts, ratios and form fields', () => {
    const v = (c: string) => e.value(def(c), m);
    expect(v('planned_visits')).toBe(10);
    expect(v('completed_visits')).toBe(8);
    expect(v('visit_adherence_pct')).toBe(60);
    expect(v('productive_visit_pct')).toBe(62.5);
    expect(v('coverage_pct')).toBe(35);
    expect(v('missed_visits')).toBe(1);
    expect(v('pending_visits')).toBe(2);
    expect(v('carry_forward_count')).toBe(3);
    expect(v('unplanned_visits')).toBe(2);
    expect(v('order_count')).toBe(4);
    expect(v('sales_value')).toBe(12500.5);
    expect(v('collection_value')).toBe(0);
    expect(v('new_customers')).toBe(2);
    expect(v('activities_done')).toBe(1);
    // later phases
    expect(v('attendance_pct')).toBeNull();
    expect(v('distance_travelled')).toBeNull();
  });

  it('planned side for target types and zero denominators', () => {
    expect(e.planned(def('completed_visits'), m)).toBe(10);
    expect(e.planned(def('coverage_pct'), m)).toBe(45);
    expect(e.planned(def('activities_done'), m)).toBe(4);
    expect(e.planned(def('sales_value'), m)).toBeNull();
    expect(e.value(def('coverage_pct'), { ...m, customers_in_scope: 0 })).toBeNull();
  });
});
