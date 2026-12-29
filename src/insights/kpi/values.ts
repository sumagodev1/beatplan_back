import { Injectable } from '@nestjs/common';
import type { z } from 'zod';
import type { AuthContext } from '../../common/decorators/auth-context.js';
import { type FieldIssue, invalid } from '../../common/errors/app-error.js';
import type { KpiPreviewRequest, KpiValues, KpiValuesRequest } from '../../contracts/insights.js';
import type { Tx } from '../../prisma/prisma.service.js';
import type { EffectiveAuthz } from '../../rbac/authz.service.js';
import { type BucketKind, daysIn, type FigureDays, MAX_TREND_DAYS, trendDays } from './figure-period.js';
import { TOTAL } from './figure-reader.js';
import { type FigureContext, FiguresService } from './figures.service.js';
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

  values(auth: AuthContext, authz: EffectiveAuthz, modules: ReadonlySet<string>, input: Input): Promise<Answer> {
    return this.answer(auth, authz, modules, () => Promise.resolve(input));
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
  ): Promise<Answer> {
    const f = this.figures;
    // two transactions: people with open changes are calculated in between, in a transaction of their own
    const plan = await f.prisma.withTenant(auth.tenantId, async (tx) => {
      const c = await f.context(tx, auth, authz, modules);
      const input = await ask(tx, c);
      const { bucket } = input;
      if (bucket && input.codes.length > MAX_TREND_CODES)
        throw invalid('Too many figures for a trend', [
          { path: 'codes', code: 'OUT_OF_RANGE', params: { max: MAX_TREND_CODES } },
        ]);
      return f.plan(tx, c, input, {
        ...(bucket ? { trend: (d: FigureDays) => this.trend(d, bucket, c.today, c.weekStart) } : {}),
        ...(bucket === 'DAY' ? { noPeriods: 'bucket' } : {}),
      });
    });
    await f.refresh(plan);
    return f.prisma.withTenant(auth.tenantId, async (tx) => {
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

  private trend(d: FigureDays, bucket: BucketKind, today: string, weekStart: number) {
    const max = MAX_TREND_DAYS[bucket];
    if (daysIn(d) > max) {
      const issue: FieldIssue = { path: 'bucket', code: 'OUT_OF_RANGE', params: { maxDays: max } };
      throw invalid('Too many days for these steps', [issue]);
    }
    return trendDays(d, bucket, today, weekStart);
  }
}
