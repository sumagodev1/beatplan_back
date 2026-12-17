import { describe, expect, it } from 'vitest';
import { weekFigures } from './week-closure.service.js';

describe('week summary figures (PHASE8 §6)', () => {
  it('derives coverage, productive, adherence, achievement and gap', () => {
    const f = weekFigures({
      employees: 2,
      planned: 40,
      completed: 30,
      unplanned: 6,
      productive: 15,
      customers: 50,
      customersVisited: 20,
      target: 36,
      sales: 1234.567,
    });
    expect(f).toMatchObject({
      coveragePct: 40,
      productivePct: 50,
      adherencePct: 60, // (30 − 6 unplanned) / 40
      achievementPct: 83.33,
      gap: 6,
      sales: 1234.57,
    });
  });

  it('no denominators → null percentages; no target → no achievement', () => {
    const f = weekFigures({ employees: 0 });
    expect(f).toMatchObject({ coveragePct: null, productivePct: null, adherencePct: null, target: null, gap: null });
  });
});
