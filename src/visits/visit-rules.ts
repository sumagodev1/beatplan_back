/** Pure visit execution rules (PHASE9_CONTRACT §6.2). */
import { recordedTime as sharedRecordedTime } from '../attendance/attendance-rules.js';

export type VisitPolicy = {
  radiusM: number;
  outOfRadiusAction: 'BLOCK' | 'FLAG';
  allowUnplanned: boolean;
  unplannedNeedsApproval: boolean;
  minDurationMin: number;
  photoRequired: boolean;
  signatureRequired: boolean;
  requireAttendance: boolean;
  startFieldWorkStep: boolean;
  productiveRule: ProductiveRule;
  evidenceMissingAction: 'BLOCK' | 'FLAG';
  shortDurationAction: 'BLOCK' | 'FLAG';
  mockLocationAction: 'BLOCK' | 'FLAG';
  accuracyThresholdM: number;
  clockSkewToleranceMin: number;
};

/** Purpose master metadata (overrides the visit policies for that purpose). */
export type PurposeRule = {
  formKey: string | null;
  formRequired: boolean;
  photoMin: number | null;
  signatureRequired: boolean | null;
  minDurationMin: number | null;
  outcomeRequired: boolean;
};

/**
 * Options of the policy `visit.productiveRule` (PHASE9_CONTRACT §6; Phase 11 §8.1 adds OUTCOME_OR_FORM_OR_TASK = the
 * guide's rule). The policy field (prisma/seed-policy.ts) holds the same list and the default; the fallback below is
 * used only when the field is missing altogether.
 */
export const PRODUCTIVE_RULES = ['OUTCOME', 'OUTCOME_OR_FORM', 'OUTCOME_OR_TASK', 'OUTCOME_OR_FORM_OR_TASK'] as const;
export type ProductiveRule = (typeof PRODUCTIVE_RULES)[number];

const n = (v: unknown, d: number) => (typeof v === 'number' && Number.isFinite(v) ? v : d);
const b = (v: unknown, d: boolean) => (typeof v === 'boolean' ? v : d);
const s = <T extends string>(v: unknown, opts: readonly T[], d: T): T => (opts.includes(v as T) ? (v as T) : d);
const BF = ['BLOCK', 'FLAG'] as const;

export function visitPolicyOf(effective: Record<string, unknown>): VisitPolicy {
  const v = (effective.visit ?? {}) as Record<string, unknown>;
  const g = (effective.gps ?? {}) as Record<string, unknown>;
  const a = (effective.attendance ?? {}) as Record<string, unknown>;
  return {
    radiusM: n(v.radiusM, 200),
    outOfRadiusAction: s(v.outOfRadiusAction, BF, 'FLAG'),
    allowUnplanned: b(v.allowUnplanned, true),
    unplannedNeedsApproval: b(v.unplannedNeedsApproval, false),
    minDurationMin: n(v.minDurationMin, 5),
    photoRequired: b(v.photoRequired, true),
    signatureRequired: b(v.signatureRequired, false),
    requireAttendance: b(v.requireAttendance, true),
    // Phase 10 (§7.4): with requireAttendance, "attendance" also means field work started
    startFieldWorkStep: b(a.startFieldWorkStep, false),
    productiveRule: s(v.productiveRule, PRODUCTIVE_RULES, 'OUTCOME_OR_FORM_OR_TASK'),
    evidenceMissingAction: s(v.evidenceMissingAction, BF, 'BLOCK'),
    shortDurationAction: s(v.shortDurationAction, BF, 'BLOCK'),
    mockLocationAction: s(g.mockLocationAction, BF, 'FLAG'),
    accuracyThresholdM: n(g.accuracyThresholdM, 50),
    clockSkewToleranceMin: n(a.clockSkewToleranceMin, 10),
  };
}

/** The numbers a visit purpose may ask for, and how far (P11-C56). */
export type PurposeLimits = Record<'photoMin' | 'minDurationMin', { min: number; max: number }>;

/** What is wrong with the numbers of a purpose that is being saved (none given or null: the policy decides). */
export function purposeErrors(md: Record<string, unknown> | null | undefined, limits: PurposeLimits) {
  return (Object.keys(limits) as (keyof PurposeLimits)[]).flatMap((key) => {
    const value = md?.[key];
    const { min, max } = limits[key];
    if (value === undefined || value === null) return [];
    if (Number.isInteger(value) && (value as number) >= min && (value as number) <= max) return [];
    return [{ path: `metadata.${key}`, code: 'RANGE', params: { min, max, integer: true } }];
  });
}

/** Values saved before the limits: capped, never refused: nobody is stuck in a visit that cannot be completed. */
export function purposeRuleOf(md: Record<string, unknown> | null | undefined, limits: PurposeLimits): PurposeRule {
  const m = md ?? {};
  const within = (key: keyof PurposeLimits) => {
    const value = m[key];
    if (typeof value !== 'number' || !Number.isFinite(value)) return null;
    return Math.min(limits[key].max, Math.max(limits[key].min, Math.ceil(value)));
  };
  return {
    formKey: typeof m.formKey === 'string' && m.formKey ? m.formKey : null,
    formRequired: m.formRequired === true,
    photoMin: within('photoMin'),
    signatureRequired: typeof m.signatureRequired === 'boolean' ? m.signatureRequired : null,
    minDurationMin: within('minDurationMin'),
    outcomeRequired: m.outcomeRequired === true,
  };
}

export type RadiusResult = 'INSIDE' | 'OUTSIDE' | 'NO_CUSTOMER_LOCATION' | 'NO_FIX';
export function radiusResult(
  distanceM: number | null,
  hasCustomer: boolean,
  hasFix: boolean,
  radiusM: number,
): RadiusResult {
  if (!hasCustomer) return 'NO_CUSTOMER_LOCATION';
  if (!hasFix || distanceM === null) return 'NO_FIX';
  return distanceM <= radiusM ? 'INSIDE' : 'OUTSIDE';
}

/** What a completion is missing (photo / signature: per the purpose, else the policy). */
export function missingEvidence(
  p: VisitPolicy,
  r: PurposeRule,
  got: { photos: number; signature: boolean; form: boolean; outcomes: number },
): { hard: string[]; soft: string[] } {
  const hard: string[] = [];
  const soft: string[] = [];
  const photoMin = r.photoMin ?? (p.photoRequired ? 1 : 0);
  const sig = r.signatureRequired ?? p.signatureRequired;
  if (got.photos < photoMin) soft.push('photo');
  if (sig && !got.signature) soft.push('signature');
  if (r.formRequired && !got.form) hard.push('form');
  if (r.outcomeRequired && got.outcomes === 0) hard.push('outcome');
  return { hard, soft };
}

/**
 * Recorded time of an offline action (review L5: one implementation, shared with attendance —
 * `attendance-rules.recordedTime`): the phone's clock corrected by the batch skew when known (beyond the tolerance the
 * server time is used and CLOCK_SKEW flagged); without skew the server time when the op arrives within the offline
 * threshold (SYNC_OFFLINE_THRESHOLD_SECONDS), else the client time + OFFLINE. Never in the future, never before
 * `floor`.
 */
export function recordedTime(
  clientTime: string,
  now: Date,
  skewMs: number | null,
  toleranceMin: number,
  floor: Date | null,
  offlineThresholdMs: number,
): { at: Date; flags: string[] } {
  return sharedRecordedTime({
    clientTime: new Date(clientTime),
    now,
    skewMs,
    toleranceMin,
    offlineThresholdMs,
    previous: floor,
  });
}
