import { DEFAULT_BILLING_POLICY, parseBillingPolicy, trialDaysOf } from './billing-policy.js';

describe('billing.policy parsing (close-out E3)', () => {
  it('accepts the settings-API shape and the older renewalReminderDays shape', () => {
    expect(parseBillingPolicy({ reminderDays: [10, 3], graceDays: 2, trialDays: 30 })).toEqual({
      renewalReminderDays: [10, 3],
      graceDays: 2,
    });
    expect(parseBillingPolicy({ renewalReminderDays: [7], graceDays: 1 })).toEqual({
      renewalReminderDays: [7],
      graceDays: 1,
    });
  });

  it('falls back to the defaults for invalid / missing values', () => {
    expect(parseBillingPolicy(null)).toEqual(DEFAULT_BILLING_POLICY);
    expect(parseBillingPolicy({ reminderDays: 'soon' })).toEqual(DEFAULT_BILLING_POLICY);
    expect(trialDaysOf({ trialDays: 21 })).toBe(21);
    expect(trialDaysOf({ trialDays: 0 })).toBe(14);
    expect(trialDaysOf(undefined)).toBe(14);
  });
});
