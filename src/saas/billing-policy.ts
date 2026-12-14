import { BillingPolicy } from '../contracts/billing.js';

export const BILLING_POLICY_KEY = 'billing.policy';
/** Fallback when platform_settings has no (valid) billing.policy row; the stored default is seeded by migration. */
export const DEFAULT_BILLING_POLICY: BillingPolicy = { renewalReminderDays: [30, 15, 7, 1], graceDays: 0 };
export const DEFAULT_TRIAL_DAYS = 14;

/**
 * Reads the stored `billing.policy` value. The system-settings API (close-out E3) stores
 * `{reminderDays, graceDays, trialDays}`; rows written before it use `renewalReminderDays`. Both are accepted; an
 * invalid value falls back to the default.
 */
export function parseBillingPolicy(raw: unknown): BillingPolicy {
  const o = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : null;
  if (!o) return DEFAULT_BILLING_POLICY;
  const normalized = { renewalReminderDays: o.renewalReminderDays ?? o.reminderDays, graceDays: o.graceDays };
  const p = BillingPolicy.safeParse(normalized);
  return p.success ? p.data : DEFAULT_BILLING_POLICY;
}

/** Platform default trial length (billing.policy.trialDays) — used when a new plan does not set its own. */
export function trialDaysOf(raw: unknown): number {
  const v = raw && typeof raw === 'object' ? (raw as Record<string, unknown>).trialDays : undefined;
  return typeof v === 'number' && Number.isInteger(v) && v >= 1 && v <= 365 ? v : DEFAULT_TRIAL_DAYS;
}
