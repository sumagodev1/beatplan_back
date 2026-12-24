import { describe, expect, it } from 'vitest';
import { PERMISSIONS } from '../../../prisma/seed-rbac.js';
import { KpiDefinitionCreateRequest, KpiDefinitionUpdateRequest } from '../../contracts/insights.js';
import { KPI_CATALOGUE, kpiDefinitionOf } from '../../planning/planning-defaults.js';
import {
  derive,
  formulaIssues,
  type KpiFormula,
  kpiAccess,
  type KpiPeer,
  measureOf,
  MEASURES,
  readFormula,
  sameFormula,
  standardIssues,
  thresholdIssues,
} from './catalogue.js';
import { dynMeasuresOf, type KpiVersionView, liveVersions, type LoadedKpi, versionOn } from './definitions.js';

const seed = new Map(KPI_CATALOGUE.map((k) => [k.code, k]));
const formulas = new Map<string, KpiFormula | null>(KPI_CATALOGUE.map((k) => [k.code, k.formula]));
const peers = new Map<string, KpiPeer>(
  KPI_CATALOGUE.map((k) => [k.code, { unit: k.unit, active: k.active ?? true, formulas: [k.formula] }]),
);
const dynKnown = new Set(['field:orderValue', 'field:collectionAmount', 'outcome:ORDER']);
const check = (formula: KpiFormula, unit = 'COUNT', code = 'x_own') =>
  formulaIssues(formula, { code, unit, peers, dynKnown }).map((i) => `${i.path}:${i.code}`);
const d = (code: string) => derive(seed.get(code)!.formula, formulas);

describe('measure catalogue (PHASE11_CONTRACT §2.4)', () => {
  it('every measure names an existing view key and the module of that key', () => {
    const module = new Map(PERMISSIONS.map((p) => [p.key, p.module]));
    for (const m of MEASURES)
      expect([m.key, m.requires, m.module]).toEqual([m.key, m.requires, module.get(m.requires)]);
    expect(new Set(MEASURES.map((m) => m.key)).size).toBe(MEASURES.length);
  });

  it('closed values exist for exactly the measures of the contract, and for field / outcome measures', () => {
    expect(
      MEASURES.filter((m) => m.frozen)
        .map((m) => m.key)
        .sort(),
    ).toEqual(
      [
        'planned_visits',
        'planned_to_date',
        'completed_visits',
        'completed_planned_visits',
        'unplanned_visits',
        'productive_visits',
        'missed_visits',
        'pending_visits',
        'carry_forward_count',
        'rescheduled_visits',
        'reassigned_visits',
        'coverage_due',
        'coverage_visited',
        'coverage_planned',
        'visited_not_due',
        'no_frequency',
      ].sort(),
    );
    expect(measureOf('field:orderValue')).toMatchObject({ frozen: true, requires: 'visit.record.view' });
    expect(measureOf('outcome:ORDER')).toMatchObject({ frozen: true, module: 'visits' });
    expect(measureOf("field:x' OR 1=1")).toBeUndefined();
    expect(measureOf('constructor')).toBeUndefined();
  });
});

describe('seeded KPIs (§2.5)', () => {
  it('every seeded formula is readable and keeps to the rules; only the score is switched off', () => {
    for (const k of KPI_CATALOGUE) {
      expect(readFormula(kpiDefinitionOf(k)), k.code).toEqual(k.formula);
      if (k.formula.kind !== 'TARGET') expect(check(k.formula, k.unit, k.code), k.code).toEqual([]);
      expect(thresholdIssues(k.thresholds, k.direction), k.code).toEqual([]);
    }
    expect(KPI_CATALOGUE.filter((k) => k.active === false).map((k) => k.code)).toEqual(['productivity_score']);
  });

  it('view keys, modules and "has a closed value" come from the measures', () => {
    expect(d('distance_travelled')).toMatchObject({ requires: ['gps.timeline.view'], modules: ['gps_tracking'] });
    expect(d('tracking_compliance_pct').requires).toEqual(['gps.timeline.view']);
    expect(d('expense_per_visit')).toMatchObject({
      requires: ['exp.claim.view', 'visit.record.view'],
      modules: ['expenses', 'visits'],
      frozenAtClosure: false,
    });
    expect(d('visit_adherence_pct')).toMatchObject({
      requires: ['plan.record.view', 'visit.record.view'],
      frozenAtClosure: true,
      period: false,
    });
    expect(d('coverage_pct')).toMatchObject({
      requires: ['customer.record.view'],
      frozenAtClosure: true,
      period: true,
    });
    expect(d('productivity_score')).toMatchObject({
      requires: ['att.record.view', 'plan.record.view', 'task.record.view', 'visit.record.view'],
      modules: ['attendance', 'beat_planning', 'tasks', 'visits'],
      frozenAtClosure: false,
    });
    expect([...seed.keys()].filter((c) => d(c).frozenAtClosure).sort()).toEqual(
      [
        'planned_visits',
        'completed_visits',
        'visit_adherence_pct',
        'productive_visit_pct',
        'coverage_pct',
        'missed_visits',
        'pending_visits',
        'carry_forward_count',
        'unplanned_visits',
        'sales_value',
        'order_count',
        'collection_value',
      ].sort(),
    );
  });
});

describe('who gets a KPI (§2.2, §2.5)', () => {
  const score = seed.get('productivity_score')!.formula;
  const need = d('productivity_score');
  const all = { permissions: new Set(need.requires), modules: new Set(need.modules) };

  it('composite: complete with every key; without any single key it is refused as a whole', () => {
    expect(kpiAccess(score, formulas, all)).toEqual({ allowed: true, leftOut: [] });
    expect(need.requires).toHaveLength(4);
    for (const k of need.requires) {
      const permissions = new Set(need.requires.filter((x) => x !== k));
      expect(kpiAccess(score, formulas, { ...all, permissions }), k).toEqual({ allowed: false, reason: 'PERMISSION' });
    }
  });

  it('composite: a component whose module is off for the organization is left out, the rest still needs its keys', () => {
    const modules = new Set(need.modules.filter((m) => m !== 'tasks'));
    const permissions = new Set(need.requires.filter((k) => k !== 'task.record.view'));
    expect(kpiAccess(score, formulas, { permissions, modules })).toEqual({
      allowed: true,
      leftOut: ['task_completion_pct'],
    });
    permissions.delete('att.record.view');
    expect(kpiAccess(score, formulas, { permissions, modules })).toEqual({ allowed: false, reason: 'PERMISSION' });
    expect(kpiAccess(score, formulas, { permissions: new Set(), modules: new Set() })).toEqual({
      allowed: false,
      reason: 'MODULE',
    });
  });

  it('a component that is gone or unreadable refuses the composite (fail closed)', () => {
    const broken = new Map(formulas).set('attendance_pct', null);
    expect(kpiAccess(score, broken, all)).toEqual({ allowed: false, reason: 'PERMISSION' });
  });

  it('a ratio needs the keys of both parts; own figures need no key but the module', () => {
    const f = seed.get('expense_per_visit')!.formula;
    const modules = new Set(['expenses', 'visits']);
    const only = (k: string) => kpiAccess(f, formulas, { permissions: new Set([k]), modules });
    expect(only('visit.record.view')).toEqual({ allowed: false, reason: 'PERMISSION' });
    expect(only('exp.claim.view')).toEqual({ allowed: false, reason: 'PERMISSION' });
    expect(kpiAccess(f, formulas, { permissions: new Set(), modules, own: true }).allowed).toBe(true);
    expect(kpiAccess(f, formulas, { permissions: new Set(), modules: new Set(['visits']), own: true })).toEqual({
      allowed: false,
      reason: 'MODULE',
    });
  });
});

describe('rules for a saved formula (§2.3)', () => {
  const sum = (numerator: Record<string, number>, scale = 1): KpiFormula => ({ kind: 'SUM', numerator, scale });
  const ratio = (n: Record<string, number>, x: Record<string, number>, scale = 100): KpiFormula => ({
    kind: 'RATIO',
    numerator: n,
    denominator: x,
    scale,
  });

  it('weights, denominators, unknown and mixed measures', () => {
    expect(check(sum({ completed_visits: 1000, missed_visits: -1000 }))).toEqual([]);
    expect(check(sum({ completed_visits: 1000.1 }))).toEqual(['formula.numerator.completed_visits:OUT_OF_RANGE']);
    expect(check(sum({ completed_visits: 0.00001 }))).toEqual(['formula.numerator.completed_visits:OUT_OF_RANGE']);
    expect(check(sum({ completed_visits: 0 }))).toEqual(['formula.numerator:NO_WEIGHT']);
    expect(check(ratio({ completed_visits: 1 }, { planned_visits: -1, missed_visits: 0 }), 'PERCENT')).toEqual([
      'formula.denominator:NO_POSITIVE_WEIGHT',
    ]);
    expect(check(sum({ nope: 1 }))).toEqual(['formula.numerator.nope:UNKNOWN_MEASURE']);
    expect(check(sum({ 'field:nope': 1 }))).toEqual(['formula.numerator.field:nope:UNKNOWN_MEASURE']);
    expect(check(sum({ actual: 1 }))).toEqual(['formula.numerator.actual:UNKNOWN_MEASURE']);
    expect(check(ratio({ completed_visits: 1 }, { coverage_due: 1 }), 'PERCENT')).toEqual(['formula:MIXED_GRAIN']);
    expect(check(ratio({ completed_visits: 1 }, { planned_visits: 1 }, 1), 'PERCENT')).toEqual([
      'formula.scale:OUT_OF_RANGE',
    ]);
    expect(check({ kind: 'SUM', scale: 1 })).toEqual(['formula.numerator:REQUIRED']);
    expect(check({ ...sum({ completed_visits: 1 }), denominator: { planned_visits: 1 } })).toEqual([
      'formula.denominator:NOT_ALLOWED',
    ]);
    expect(check({ kind: 'TARGET', numerator: { actual: 1 }, scale: 1 })).toEqual(['formula.kind:NOT_ALLOWED']);
  });

  it('composite: weights 0–100 with the sum 100, percentages only, never a composite', () => {
    const c = (components: Record<string, number>): KpiFormula => ({ kind: 'COMPOSITE', components, scale: 1 });
    expect(check(c({ attendance_pct: 33.3333, coverage_pct: 66.6667 }), 'PERCENT')).toEqual([]);
    expect(check(c({ attendance_pct: 60, coverage_pct: 39 }), 'PERCENT')).toEqual(['formula.components:SUM_NOT_100']);
    expect(check(c({ attendance_pct: 110, coverage_pct: -10 }), 'PERCENT')).toEqual([
      'formula.components.attendance_pct:OUT_OF_RANGE',
      'formula.components.coverage_pct:OUT_OF_RANGE',
    ]);
    expect(check(c({ productivity_score: 100 }), 'PERCENT')).toEqual([
      'formula.components.productivity_score:NOT_ALLOWED',
    ]);
    expect(check(c({ x_own: 100 }), 'PERCENT')).toEqual(['formula.components.x_own:NOT_ALLOWED']);
    expect(check(c({ sales_value: 50, nope: 50 }), 'PERCENT')).toEqual([
      'formula.components.sales_value:NOT_ALLOWED',
      'formula.components.nope:UNKNOWN_KPI',
    ]);
    expect(check(c({ target_achievement_pct: 100 }), 'PERCENT')).toEqual([
      'formula.components.target_achievement_pct:NOT_ALLOWED',
    ]);
  });

  it('a standard KPI: weights and field / outcome measure may change, its structure not', () => {
    const att = [seed.get('attendance_pct')!.formula];
    expect(standardIssues(ratio({ attended_days: 1, half_days: -0.5 }, { working_day: 1 }), att)).toEqual([]);
    expect(standardIssues(ratio({ attended_days: 1 }, { working_day: 1 }), att)).toHaveLength(1);
    expect(standardIssues(sum({ 'field:billed': 1 }), [seed.get('sales_value')!.formula])).toEqual([]);
    expect(standardIssues(sum({ completed_visits: 1 }), [seed.get('sales_value')!.formula])).toHaveLength(1);
  });

  it('thresholds follow the direction', () => {
    const codes = (g: number, w: number, dir: 'UP' | 'DOWN' | 'NONE') =>
      thresholdIssues({ good: g, warn: w }, dir).map((i) => i.code);
    expect([codes(80, 60, 'UP'), codes(60, 80, 'UP'), codes(80, 80, 'UP')]).toEqual([
      [],
      ['WRONG_ORDER'],
      ['WRONG_ORDER'],
    ]);
    expect([codes(10, 20, 'DOWN'), codes(20, 10, 'DOWN'), codes(1, 2, 'NONE')]).toEqual([
      [],
      ['WRONG_ORDER'],
      ['NOT_ALLOWED'],
    ]);
  });

  it('requires, module(s) and frozenAtClosure are never accepted from a client', () => {
    const formula = { kind: 'SUM', numerator: { distance_km: 1 } };
    const create = { code: 'x_km', labels: { en: 'Km' }, unit: 'DISTANCE', formula };
    expect(KpiDefinitionCreateRequest.safeParse(create).success).toBe(true);
    expect(KpiDefinitionUpdateRequest.safeParse({ version: 1, formula }).success).toBe(true);
    for (const extra of [
      { requires: [] },
      { module: 'visits' },
      { modules: [] },
      { frozenAtClosure: true },
      { definition: {} },
    ]) {
      expect(KpiDefinitionCreateRequest.safeParse({ ...create, ...extra }).success).toBe(false);
      expect(KpiDefinitionUpdateRequest.safeParse({ version: 1, ...extra }).success).toBe(false);
      expect(KpiDefinitionCreateRequest.safeParse({ ...create, formula: { ...formula, ...extra } }).success).toBe(
        false,
      );
    }
  });

  it('a stored formula that cannot be calculated reads as "please define again"', () => {
    for (const formula of [
      undefined,
      'target - actual',
      { kind: 'SQL', numerator: { completed_visits: 1 }, scale: 1 },
      { kind: 'SUM', numerator: { nope: 1 }, scale: 1 },
      { kind: 'SUM', numerator: { completed_visits: 'x' }, scale: 1 },
      { kind: 'RATIO', numerator: { completed_visits: 1 }, scale: 100 },
      { kind: 'SUM', numerator: { completed_visits: 1 }, scale: 0 },
    ])
      expect(readFormula({ formula }), JSON.stringify(formula)).toBeNull();
    expect(sameFormula(sum({ a: 1, b: 2 }), sum({ b: 2, a: 1 }))).toBe(true);
    expect(sameFormula(sum({ a: 1 }), sum({ a: 2 }))).toBe(false);
  });
});

describe('the version in force on a day (§2.3)', () => {
  const v = (
    version: number,
    effectiveFrom: string | null,
    numerator: Record<string, number> | null,
  ): KpiVersionView => ({
    version,
    effectiveFrom,
    formula: numerator ? { kind: 'SUM', numerator, scale: 1 } : null,
    direction: 'NONE',
    thresholds: null,
    plannedSource: null,
    changeNote: null,
    release: null,
    actorUserId: null,
    createdAt: new Date(0),
  });
  const history = [
    v(1, null, null),
    v(2, '2026-01-10', { 'field:a': 1 }),
    v(3, '2026-06-01', { 'field:b': 1 }),
    v(5, '2026-09-01', { 'field:c': 1 }),
    v(6, '2026-08-01', { 'field:d': 1 }),
  ];
  const on = (day: string) => versionOn(history, day)?.version;

  it('last saved version that has started; a later decision replaces a scheduled one; earliest before the first', () => {
    expect(['2025-01-01', '2026-01-10', '2026-05-31', '2026-06-01', '2026-08-01', '2026-10-01'].map(on)).toEqual([
      2, 2, 2, 3, 6, 6,
    ]);
    expect(versionOn([v(1, null, null)], '2026-01-01')).toBeNull();
    expect(liveVersions(history, '2026-07-01').map((x) => x.version)).toEqual([3, 6]);
  });

  it('field / outcome measures of every version of an active KPI are kept in the facts', () => {
    const kpi = (active: boolean, versions: KpiVersionView[]) => ({ active, versions }) as unknown as LoadedKpi;
    expect(dynMeasuresOf([kpi(true, history), kpi(false, [v(1, '2026-01-01', { 'outcome:X': 1 })])])).toEqual([
      'field:a',
      'field:b',
      'field:c',
      'field:d',
    ]);
  });
});
