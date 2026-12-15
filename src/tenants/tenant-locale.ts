import { DEFAULT_LOCALE } from '../common/notify/notification-templates.service.js';

/** Default language of an organization (tenants.policy_settings.locale | language, 2-letter), else the platform default. */
export function tenantLocale(t: { policyDefaults: unknown }): string {
  const p = t.policyDefaults as { locale?: unknown; language?: unknown } | null;
  const l = p?.locale ?? p?.language;
  return typeof l === 'string' && /^[a-z]{2}$/.test(l) ? l : DEFAULT_LOCALE;
}
