import { Injectable } from '@nestjs/common';
import type { z } from 'zod';
import type { AuthContext } from '../../common/decorators/auth-context.js';
import { type FieldIssue, invalid } from '../../common/errors/app-error.js';
import type { KpiPreviewRequest, KpiValues, KpiValuesRequest } from '../../contracts/insights.js';
import type { Tx } from '../../prisma/prisma.service.js';
import type { EffectiveAuthz } from '../../rbac/authz.service.js';
import {
  type BucketKind,
  calculatedDays,
  daysIn,
  type FigureDays,
  MAX_CALCULATED,
  MAX_TREND_DAYS,
  trendDays,
} from './figure-period.js';
import { TOTAL } from './figure-reader.js';
import { type FigureContext, type FigurePlan, FiguresService, type PlanOptions } from './figures.service.js';
import { KpiDefinitionsService } from './kpi-definitions.service.js';

type Input = z.output<typeof KpiValuesRequest>;
type Answer = z.output<typeof KpiValues>;

/** Codes of a request with a trend: each point is a calculation of its own (§8.2a). */
const MAX_TREND_CODES = 10;

/** POST /kpis/values (PHASE11_CONTRACT §8.2a): the figures of one subject and period. */
@Injectable()
export class KpiValuesService {
  constructor(
    private readonly figures: FiguresService,
    private readonly definitions: KpiDefinitionsService,
  ) {}

  /**
   * `surfaces`: a card of a dashboard, with the keys of that dashboard; left out: every surface key held. `storedOnly`: an
   * answer that may not wait for coverage of many people (the phone's page).
   */
  values(
    auth: AuthContext,
    authz: EffectiveAuthz,
    modules: ReadonlySet<string>,
    input: Input,
    surfaces?: readonly string[],
    storedOnly = false,
  ): Promise<Answer> {
    const ask = (_tx: Tx, c: FigureContext) => {
      if (surfaces) c.surfaces = [...surfaces];
      c.storedOnly = storedOnly;
      return Promise.resolve(input);
    };
    return this.answer(auth, authz, modules, ask, surfaces ? { card: 'VALUES' } : {});
  }

  /** A definition that is not saved: the same calculation with it in the place of the saved one (§2.3). */
  preview(
    auth: AuthContext,
    authz: EffectiveAuthz,
    modules: ReadonlySet<string>,
    input: z.output<typeof KpiPreviewRequest>,
  ): Promise<Answer> {
    return this.answer(auth, authz, modules, async (tx, c) => {
      const draft = await this.definitions.draft(tx, c.kpis, c.today, input);
      c.kpis = [...c.kpis.filter((k) => k.code !== draft.code), draft];
      const { subject, filters, period, compare, targetType } = input;
      return { codes: [draft.code], subject, filters, period, compare, targetType };
    });
  }

  private async answer(
    auth: AuthContext,
    authz: EffectiveAuthz,
    modules: ReadonlySet<string>,
    ask: (tx: Tx, c: FigureContext) => Promise<Input>,
    o: PlanOptions = {},
  ): Promise<Answer> {
    const f = this.figures;
    const make = async (tx: Tx, c: FigureContext) => {
      const input = await ask(tx, c);
      const { bucket } = input;
      if (bucket && input.codes.length > MAX_TREND_CODES)
        throw invalid('Too many figures for a trend', [
          { path: 'codes', code: 'OUT_OF_RANGE', params: { max: MAX_TREND_CODES } },
        ]);
      const plan = await f.plan(tx, c, input, {
        ...o,
        ...(bucket ? { trend: (d: FigureDays) => this.trend(d, bucket, c.today, c.weekStart) } : {}),
        ...(bucket === 'DAY' ? { noPeriods: 'bucket' } : {}),
      });
      if (bucket && bucket !== 'DAY') await this.notTooMany(tx, plan, bucket);
      return plan;
    };
    return f.answer(auth, authz, modules, make, async (tx, plan) => {
      const e = await f.evaluate(tx, plan, null);
      const items = (await f.values(tx, plan, e, [TOTAL])).get(TOTAL)!;
      await f.logLocation(tx, plan, e);
      return {
        ...(await f.head(tx, plan, e, items)),
        items,
        omitted: plan.omitted,
        ...(items.some((v) => v.hiddenPeople) ? { hiddenPeople: true as const } : {}),
      };
    });
  }

  /** After the scope: whoever may not see the subject learns nothing else about the request. */
  private async notTooMany(tx: Tx, plan: FigurePlan, bucket: 'WEEK' | 'MONTH'): Promise<void> {
    if ((await this.figures.toCalculate(tx, plan)) <= MAX_CALCULATED) return;
    const steps = plan.items.map((i) => ({ ...i, trend: [] }));
    const maxDays = calculatedDays(bucket, await this.figures.toCalculate(tx, { ...plan, items: steps }));
    throw invalid('Too many steps of coverage that is not stored', [
      { path: 'bucket', code: 'CALCULATED_RANGE_TOO_LONG', ...(maxDays ? { params: { maxDays } } : {}) },
    ]);
  }

  private trend(d: FigureDays, bucket: BucketKind, today: string, weekStart: number) {
    const max = MAX_TREND_DAYS[bucket];
    if (daysIn(d) > max) {
      const issue: FieldIssue = { path: 'bucket', code: 'OUT_OF_RANGE', params: { maxDays: max } };
      throw invalid('Too many days for these steps', [issue]);
    }
    return trendDays(d, bucket, today, weekStart);
  }
}
