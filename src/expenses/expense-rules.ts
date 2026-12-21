import { daysBetween, type IsoDay } from '../common/dates.js';

/**
 * Pure expense rules (PHASE9_CONTRACT §8): policy resolution per role / grade and the violation checks. Violations
 * are flags shown to the approver, never silent rejections (I.6).
 */
export type PolicyLike = {
  id: string;
  code: string;
  typeCode: string;
  appliesTo: { roleIds?: string[]; gradeCodes?: string[] };
  period: 'PER_ITEM' | 'PER_DAY' | 'PER_MONTH';
  capAmount: number | null;
  ratePerKm: number | null;
  receiptRequiredAbove: number | null;
  distanceTolerancePct: number;
  effectiveFrom: IsoDay;
  effectiveTo: IsoDay | null;
  active: boolean;
};

export type Subject = { roleIds: readonly string[]; gradeCode: string | null };

/** Specificity of a policy for the subject: role + grade 3, grade 2, role 1, everyone 0; -1 = not applicable. */
export function specificity(p: PolicyLike, s: Subject): number {
  const roles = p.appliesTo.roleIds ?? [];
  const grades = p.appliesTo.gradeCodes ?? [];
  const roleOk = roles.some((r) => s.roleIds.includes(r));
  const gradeOk = !!s.gradeCode && grades.includes(s.gradeCode);
  if (roles.length && grades.length) return roleOk && gradeOk ? 3 : -1;
  if (grades.length) return gradeOk ? 2 : -1;
  if (roles.length) return roleOk ? 1 : -1;
  return 0;
}

/**
 * Effective policy of one expense type on one day: the most specific active version wins (role + grade > grade >
 * role > everyone); several equally specific ones (several roles) → the highest cap (no cap = unlimited wins).
 */
export function resolvePolicy(
  list: readonly PolicyLike[],
  typeCode: string,
  day: IsoDay,
  s: Subject,
): PolicyLike | null {
  let best: PolicyLike | null = null;
  let bestScore = -1;
  for (const p of list) {
    if (!p.active || p.typeCode !== typeCode || p.effectiveFrom > day || (p.effectiveTo && p.effectiveTo < day))
      continue;
    const sc = specificity(p, s);
    if (sc < 0) continue;
    const higherCap =
      best &&
      (p.capAmount === null ? best.capAmount !== null : best.capAmount !== null && p.capAmount > best.capAmount);
    if (sc > bestScore || (sc === bestScore && higherCap)) {
      best = p;
      bestScore = sc;
    }
  }
  return best;
}

export type ItemLike = {
  id: string;
  typeCode: string;
  date: IsoDay;
  amount: number;
  distanceKm: number | null;
  autoDistanceKm: number | null;
  receipts: number;
  duplicateReceipt: boolean;
};

export type TypeRule = { distanceBased: boolean; receiptRequired: boolean };
export type Violation = {
  code:
    | 'OVER_CAP'
    | 'NO_RECEIPT'
    | 'DISTANCE_MISMATCH'
    | 'DUPLICATE_RECEIPT'
    | 'OUTSIDE_CLAIM_PERIOD'
    | 'FUTURE_DATE'
    | 'LATE_SUBMISSION'
    | 'POLICY_MISSING';
  policyId: string | null;
  params: Record<string, unknown>;
  message: string;
};

const r2 = (n: number) => Math.round(n * 100) / 100;

/**
 * Violations of every item of a claim. `other(typeCode, key)` = amount already claimed by the same person in other
 * live claims for the PER_DAY (key = day) / PER_MONTH (key = YYYY-MM) window.
 */
export function violationsOf(
  items: readonly ItemLike[],
  c: {
    periodFrom: IsoDay;
    periodTo: IsoDay;
    today: IsoDay;
    submitWithinDays: number;
    policyOf: (typeCode: string, day: IsoDay) => PolicyLike | null;
    typeOf: (typeCode: string) => TypeRule;
    other: (typeCode: string, period: 'PER_DAY' | 'PER_MONTH', key: string) => number;
  },
): Map<string, Violation[]> {
  const out = new Map<string, Violation[]>(items.map((i) => [i.id, []]));
  const add = (id: string, v: Violation) => out.get(id)!.push(v);
  const groups = new Map<string, { policy: PolicyLike; ids: string[]; total: number; key: string }>();
  for (const i of items) {
    const p = c.policyOf(i.typeCode, i.date);
    const t = c.typeOf(i.typeCode);
    if (i.date > c.today)
      add(i.id, { code: 'FUTURE_DATE', policyId: null, params: { date: i.date }, message: 'Date is in the future' });
    if (i.date < c.periodFrom || i.date > c.periodTo)
      add(i.id, {
        code: 'OUTSIDE_CLAIM_PERIOD',
        policyId: null,
        params: { date: i.date, periodFrom: c.periodFrom, periodTo: c.periodTo },
        message: 'Date is outside the claim period',
      });
    if (i.date <= c.today && daysBetween(i.date, c.today) > c.submitWithinDays)
      add(i.id, {
        code: 'LATE_SUBMISSION',
        policyId: null,
        params: { days: daysBetween(i.date, c.today), within: c.submitWithinDays },
        message: `Submitted more than ${c.submitWithinDays} days after the expense`,
      });
    const needsReceipt = t.receiptRequired || (p?.receiptRequiredAbove != null && i.amount > p.receiptRequiredAbove);
    if (needsReceipt && i.receipts === 0)
      add(i.id, {
        code: 'NO_RECEIPT',
        policyId: p?.id ?? null,
        params: p?.receiptRequiredAbove != null ? { above: p.receiptRequiredAbove } : {},
        message: 'A receipt is required',
      });
    if (i.duplicateReceipt)
      add(i.id, { code: 'DUPLICATE_RECEIPT', policyId: null, params: {}, message: 'The same receipt was used before' });
    if (t.distanceBased && i.distanceKm != null && i.autoDistanceKm != null) {
      const tol = p?.distanceTolerancePct ?? 10;
      const max = r2(i.autoDistanceKm * (1 + tol / 100));
      if (i.distanceKm > max)
        add(i.id, {
          code: 'DISTANCE_MISMATCH',
          policyId: p?.id ?? null,
          params: { distanceKm: i.distanceKm, autoDistanceKm: i.autoDistanceKm, tolerancePct: tol },
          message: 'Distance is more than the GPS distance',
        });
    }
    if (!p) {
      add(i.id, {
        code: 'POLICY_MISSING',
        policyId: null,
        params: { typeCode: i.typeCode },
        message: 'No expense policy applies',
      });
      continue;
    }
    if (p.capAmount == null) continue;
    if (p.period === 'PER_ITEM') {
      if (i.amount > p.capAmount)
        add(i.id, {
          code: 'OVER_CAP',
          policyId: p.id,
          params: { cap: p.capAmount, excess: r2(i.amount - p.capAmount), period: 'PER_ITEM' },
          message: `Above the limit of ${p.capAmount}`,
        });
      continue;
    }
    const key = p.period === 'PER_DAY' ? i.date : i.date.slice(0, 7);
    const g = `${p.id}|${key}`;
    const cur = groups.get(g) ?? { policy: p, ids: [], total: 0, key };
    cur.ids.push(i.id);
    cur.total += i.amount;
    groups.set(g, cur);
  }
  for (const g of groups.values()) {
    const cap = g.policy.capAmount!;
    const total = r2(g.total + c.other(g.policy.typeCode, g.policy.period as 'PER_DAY' | 'PER_MONTH', g.key));
    if (total > cap)
      for (const id of g.ids)
        add(id, {
          code: 'OVER_CAP',
          policyId: g.policy.id,
          params: { cap, excess: r2(total - cap), period: g.policy.period, total },
          message: `Above the ${g.policy.period === 'PER_DAY' ? 'daily' : 'monthly'} limit of ${cap}`,
        });
  }
  return out;
}

/** Suggested amount of a distance-based item. */
export const suggestedAmount = (distanceKm: number | null, ratePerKm: number | null) =>
  distanceKm != null && ratePerKm != null ? r2(distanceKm * ratePerKm) : null;
