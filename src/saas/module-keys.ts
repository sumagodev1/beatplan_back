import type { PullDataset, SyncEntity } from '../contracts/sync.js';

/**
 * Technical binding of code paths to entitlement module keys (feature_catalogue). Which modules a tenant has is data
 * (plan + add-ons + overrides); this only says which module a route / sync entity belongs to.
 */
export const SYNC_ENTITY_MODULE: Record<SyncEntity, string> = {
  customer: 'customers',
  visit: 'visits',
  attendance: 'attendance',
  attendance_correction: 'attendance',
  leave_request: 'attendance',
  task: 'tasks',
  expense_claim: 'expenses',
  entity_record: 'dynamic_entities',
  form_submission: 'dynamic_entities',
};

/**
 * Requirement value meaning "no module, but the subscription must be active" (EntitlementGuard → 403
 * SUBSCRIPTION_EXPIRED). Core configuration datasets use it.
 */
export const ACTIVE_SUBSCRIPTION = '@subscription-active';

/** null = core configuration (masters, terminology): no module, but only while the subscription is active. */
export const PULL_DATASET_MODULE: Record<PullDataset, string | null> = {
  customers: 'customers',
  visits: 'visits',
  attendance: 'attendance',
  masters: null,
  terminology: null,
  beats: 'beat_planning',
  plans: 'beat_planning',
  leave: 'attendance',
  tasks: 'tasks',
  expenses: 'expenses',
  entity_records: 'dynamic_entities',
};

/**
 * Entitlement requirement of a raw (unvalidated) dataset query value: its module key, ACTIVE_SUBSCRIPTION for core
 * configuration datasets, null for unknown values (validation rejects them later).
 */
export function moduleOfDataset(dataset: unknown): string | null {
  if (typeof dataset !== 'string' || !Object.hasOwn(PULL_DATASET_MODULE, dataset)) return null;
  return PULL_DATASET_MODULE[dataset as PullDataset] ?? ACTIVE_SUBSCRIPTION;
}
