import { describe, expect, it } from 'vitest';
import { MASTER_DEFAULTS } from '../../../prisma/seed-masters.js';
import { KPI_CATALOGUE } from '../../planning/planning-defaults.js';
import type { MasterEntry } from '../../planning/planning-masters.js';
import type { KpiFormula } from './catalogue.js';
import { metricOf } from '../shortfall.js';
import { targetTypeOf } from './figure-targets.js';
import { plainUnit, targetUnit, type UnitSource } from './target-unit.js';

const seeded = new Map<string, UnitSource>(KPI_CATALOGUE.map((k) => [k.code, { unit: k.unit, formulas: [k.formula] }]));
const sum = (numerator: Record<string, number>, scale = 1): KpiFormula => ({ kind: 'SUM', numerator, scale });
const src = (unit: string, ...formulas: KpiFormula[]): UnitSource => ({ unit, formulas });
const entry = (code: string, metadata: Record<string, unknown>): MasterEntry => ({
  code,
  labels: { en: code },
  metadata,
});

describe('unit of a target type (P11-B191)', () => {
  it('km and minutes only when the formula adds them as they are', () => {
    expect(plainUnit(seeded.get('distance_travelled'))).toBe('DISTANCE');
    expect(plainUnit(src('DURATION', sum({ worked_minutes: 1 })))).toBe('DURATION');
    // minutes per approval: a ratio over a count keeps minutes
    expect(plainUnit(seeded.get('approval_turnaround'))).toBe('DURATION');
    // metres by a scale or a weight, hours by a weight: no known unit
    expect(plainUnit(src('DISTANCE', sum({ distance_km: 1 }, 1000)))).toBeNull();
    expect(plainUnit(src('DISTANCE', sum({ distance_km: 1000 })))).toBeNull();
    expect(plainUnit(src('DURATION', sum({ worked_minutes: 0.0167 })))).toBeNull();
    // a measure of another type under the unit, or a ratio over minutes
    expect(plainUnit(src('DISTANCE', sum({ completed_visits: 1 })))).toBeNull();
    const perMinute: KpiFormula = {
      kind: 'RATIO',
      numerator: { distance_km: 1 },
      denominator: { worked_minutes: 1 },
      scale: 1,
    };
    expect(plainUnit(src('DISTANCE', perMinute))).toBeNull();
    // one version of another kind is enough to lose the unit; no formula at all is no unit either
    expect(plainUnit(src('DISTANCE', sum({ distance_km: 1 }), sum({ distance_km: 1 }, 1000)))).toBeNull();
    expect(plainUnit({ unit: 'DISTANCE', formulas: [null] })).toBeNull();
    // a24b on d053a55: a weight below the line changes the unit too (hours per day, metres per visit)
    const ratio = (numerator: Record<string, number>, denominator: Record<string, number>): KpiFormula => ({
      kind: 'RATIO',
      numerator,
      denominator,
      scale: 1,
    });
    expect(plainUnit(src('DURATION', ratio({ worked_minutes: 1 }, { attended_days: 60 })))).toBeNull();
    expect(plainUnit(src('DISTANCE', ratio({ distance_km: 1 }, { completed_visits: 0.001 })))).toBeNull();
    expect(plainUnit(src('DURATION', ratio({ worked_minutes: 1 }, { attended_days: 1, half_days: -0.5 })))).toBeNull();
    expect(plainUnit(src('DISTANCE', ratio({ distance_km: 1 }, { completed_visits: 1 })))).toBe('DISTANCE');
    expect(targetUnit('Hours', src('DURATION', ratio({ worked_minutes: 1 }, { attended_days: 60 })), 'COUNT')).toBe(
      'Hours',
    );
    // a version whose formula cannot be read: no certainty, the typed text
    expect(plainUnit({ unit: 'DURATION', formulas: [sum({ worked_minutes: 1 }), null] })).toBeNull();
    expect(targetUnit('Hours', { unit: 'DURATION', formulas: [sum({ worked_minutes: 1 }), null] }, 'COUNT')).toBe(
      'Hours',
    );
    expect(plainUnit(undefined)).toBeNull();
  });

  it('a percentage is always one; money and counts keep the typed text', () => {
    expect(plainUnit(seeded.get('coverage_pct'))).toBe('PERCENT');
    expect(plainUnit(seeded.get('sales_value'))).toBeNull();
    expect(plainUnit(seeded.get('completed_visits'))).toBeNull();
    expect(targetUnit('COUNT', seeded.get('coverage_pct'), 'COUNT')).toBe('PERCENT');
    expect(targetUnit('CURRENCY', seeded.get('sales_value'), 'COUNT')).toBe('CURRENCY');
  });

  it('typed text wins without a plain KPI; nothing typed falls back', () => {
    expect(targetUnit('M', seeded.get('distance_travelled'), 'COUNT')).toBe('DISTANCE');
    expect(targetUnit('Hours', src('DURATION', sum({ worked_minutes: 1 })), 'COUNT')).toBe('DURATION');
    expect(targetUnit('Hours', src('DURATION', sum({ worked_minutes: 0.0167 })), 'COUNT')).toBe('Hours');
    expect(targetUnit('M', src('DISTANCE', sum({ distance_km: 1 }, 1000)), 'COUNT')).toBe('M');
    expect(targetUnit('M', undefined, 'COUNT')).toBe('M');
    expect(targetUnit(undefined, undefined, 'COUNT')).toBe('COUNT');
    expect(targetUnit('', undefined, '')).toBe('');
  });

  it('every seeded target type keeps the unit it has today', () => {
    const types = MASTER_DEFAULTS.find((m) => m.key === 'target_type')!.values;
    expect(types.length).toBeGreaterThan(0);
    for (const t of types) {
      const kpi = seeded.get(String(t.metadata?.kpiKey));
      expect(kpi, t.code).toBeDefined();
      expect(targetUnit(t.metadata?.unit, kpi, 'COUNT'), t.code).toBe(t.metadata?.unit);
    }
  });

  it('cards: the KPI unit when plain, else a known typed unit, else the unit of the KPI', () => {
    const kpis = new Map<string, UnitSource>([
      ...seeded,
      ['own_metres', src('DISTANCE', sum({ distance_km: 1 }, 1000))],
    ]);
    const of = (metadata: Record<string, unknown>) =>
      targetTypeOf(entry('T', metadata), [entry('T', metadata)], (c) => kpis.get(c)).unit;
    expect(of({ kpiKey: 'distance_travelled', unit: 'M' })).toBe('DISTANCE');
    expect(of({ kpiKey: 'distance_travelled', unit: 'COUNT' })).toBe('DISTANCE');
    expect(of({ kpiKey: 'coverage_pct', unit: 'COUNT' })).toBe('PERCENT');
    expect(of({ kpiKey: 'sales_value', unit: 'CURRENCY' })).toBe('CURRENCY');
    // an own formula: as before — a known typed unit, else the KPI's
    expect(of({ kpiKey: 'own_metres', unit: 'COUNT' })).toBe('COUNT');
    expect(of({ kpiKey: 'own_metres', unit: 'M' })).toBe('DISTANCE');
  });

  it('a type without an English label is named by its code in words in a notice', () => {
    expect(metricOf({ mr: 'स्वतःचे' }, 'OWN_TYPE')).toEqual({ mr: 'स्वतःचे', en: 'Own type' });
    expect(metricOf({ en: 'Distance', hi: 'दूरी' }, 'SKM')).toEqual({ en: 'Distance', hi: 'दूरी' });
  });
});
