import type { PullDataset, SyncEntity } from '../contracts/sync.js';

/**
 * Technical binding of code paths to entitlement module keys (feature_catalogue). Which modules a tenant has is data
 * (plan + add-ons + overrides); this only says which module a route / sync entity belongs to.
 */
export const SYNC_ENTITY_MODULE: Record<SyncEntity, string> = {
  customer: 'customers',
  visit: 'visits',
  attendance: 'attendance',
};

/** null = core configuration, always available while the subscription is active. */
export const PULL_DATASET_MODULE: Record<PullDataset, string | null> = {
  customers: 'customers',
  visits: 'visits',
  attendance: 'attendance',
  masters: null,
  terminology: null,
};

/** Module of a raw (unvalidated) dataset query value; unknown values → null (validation rejects them later). */
export function moduleOfDataset(dataset: unknown): string | null {
  return typeof dataset === 'string' && Object.hasOwn(PULL_DATASET_MODULE, dataset)
    ? PULL_DATASET_MODULE[dataset as PullDataset]
    : null;
}
