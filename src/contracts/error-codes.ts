/**
 * Stable API error codes (BUILD_GUIDE H.1). Never rename or remove a code: released mobile builds depend on them.
 * Additions: INTERNAL_ERROR (unexpected 5xx) and the Phase 2 auth codes INVALID_CREDENTIALS, ACCOUNT_INACTIVE,
 * ACCOUNT_LOCKED, DEVICE_LIMIT_REACHED, PASSWORD_POLICY_FAILED (docs/generated/PHASE2_CONTRACT.md §1).
 */
export const ERROR_CODES = [
  'UNAUTHENTICATED',
  'TOKEN_EXPIRED',
  'FORBIDDEN',
  'CHANNEL_NOT_ALLOWED',
  'SCOPE_VIOLATION',
  'TENANT_SUSPENDED',
  'SUBSCRIPTION_EXPIRED',
  'ENTITLEMENT_NOT_AVAILABLE',
  'MODULE_NOT_ENABLED',
  'FEATURE_NOT_INCLUDED',
  'USER_LIMIT_EXCEEDED',
  'HIERARCHY_LIMIT_EXCEEDED',
  'QUOTA_EXCEEDED',
  'STORAGE_LIMIT_EXCEEDED',
  'VALIDATION_FAILED',
  'INVALID_TRANSITION',
  'EVIDENCE_REQUIRED',
  'CONFLICT',
  'DUPLICATE',
  'NOT_FOUND',
  'RATE_LIMITED',
  'FORCE_UPDATE_REQUIRED',
  'MAINTENANCE_BLOCKED',
  'DEVICE_NOT_ALLOWED',
  'DEVICE_REVOKED',
  'INTERNAL_ERROR',
  'INVALID_CREDENTIALS',
  'ACCOUNT_INACTIVE',
  'ACCOUNT_LOCKED',
  'DEVICE_LIMIT_REACHED',
  'PASSWORD_POLICY_FAILED',
  /** Phase 7: possible duplicate customer (details.candidates); retry with duplicateOverride */
  'DUPLICATE_SUSPECTED',
  /** Phase 7: the change touches open future visits / plan items (details.impact); repeat with confirmImpact: true */
  'IMPACT_CONFIRMATION_REQUIRED',
  /**
   * Phase 8 (409): something goes beyond its parent. Details by case (review L11):
   * - target allocation: { key, code, remaining, parentValue, allocated, parentAllocationId, nodeId }
   * - target value below what is allocated: { reason: 'BELOW_ALLOCATED', key, remaining, parentValue, allocated }
   * - weekly plan over an approved monthly commitment (submit / change-request apply): { metricCode, nodeId,
   *   parentValue, allocated (= planned visits of the month incl. this plan), remaining (negative when over) }
   */
  'EXCEEDS_PARENT',
  /** Phase 9 (403): location consent missing / outdated — details { disclosureVersion, policyHash } */
  'CONSENT_REQUIRED',
  /** Phase 9 (409): leave balance too low — details { available, requested } */
  'INSUFFICIENT_BALANCE',
  /** Phase 11 exports: 409 the file is not finished { status }, 410 deleted after its time { reason }, 403 access changed */
  'EXPORT_NOT_READY',
  'EXPORT_EXPIRED',
  'EXPORT_SCOPE_CHANGED',
  /** Phase 11 reports: the query took too long; narrow the filters or export */
  'REPORT_TIMEOUT',
  /** P11-C82 (409): `forUserId` names somebody other than the signed-in person; nothing was stored. Send it as them */
  'PERSON_MISMATCH',
  /** Phase 11 report files: days of it are still being prepared; the file is made when they are ready */
  'REPORT_BUILDING',
] as const;

export type ErrorCode = (typeof ERROR_CODES)[number];

/** Default HTTP status and retryability per code. */
export const ERROR_HTTP: Record<ErrorCode, { status: number; retryable: boolean }> = {
  UNAUTHENTICATED: { status: 401, retryable: false },
  TOKEN_EXPIRED: { status: 401, retryable: false },
  FORBIDDEN: { status: 403, retryable: false },
  CHANNEL_NOT_ALLOWED: { status: 403, retryable: false },
  SCOPE_VIOLATION: { status: 403, retryable: false },
  TENANT_SUSPENDED: { status: 403, retryable: false },
  SUBSCRIPTION_EXPIRED: { status: 403, retryable: false },
  ENTITLEMENT_NOT_AVAILABLE: { status: 403, retryable: false },
  MODULE_NOT_ENABLED: { status: 403, retryable: false },
  FEATURE_NOT_INCLUDED: { status: 403, retryable: false },
  USER_LIMIT_EXCEEDED: { status: 409, retryable: false },
  HIERARCHY_LIMIT_EXCEEDED: { status: 409, retryable: false },
  QUOTA_EXCEEDED: { status: 409, retryable: false },
  STORAGE_LIMIT_EXCEEDED: { status: 409, retryable: false },
  VALIDATION_FAILED: { status: 400, retryable: false },
  INVALID_TRANSITION: { status: 409, retryable: false },
  EVIDENCE_REQUIRED: { status: 422, retryable: false },
  CONFLICT: { status: 409, retryable: false },
  DUPLICATE: { status: 409, retryable: false },
  NOT_FOUND: { status: 404, retryable: false },
  RATE_LIMITED: { status: 429, retryable: true },
  FORCE_UPDATE_REQUIRED: { status: 426, retryable: false },
  MAINTENANCE_BLOCKED: { status: 503, retryable: false },
  DEVICE_NOT_ALLOWED: { status: 403, retryable: false },
  DEVICE_REVOKED: { status: 403, retryable: false },
  INTERNAL_ERROR: { status: 500, retryable: true },
  INVALID_CREDENTIALS: { status: 401, retryable: false },
  ACCOUNT_INACTIVE: { status: 403, retryable: false },
  ACCOUNT_LOCKED: { status: 423, retryable: true },
  DEVICE_LIMIT_REACHED: { status: 403, retryable: false },
  PASSWORD_POLICY_FAILED: { status: 422, retryable: false },
  DUPLICATE_SUSPECTED: { status: 409, retryable: false },
  IMPACT_CONFIRMATION_REQUIRED: { status: 409, retryable: false },
  EXCEEDS_PARENT: { status: 409, retryable: false },
  CONSENT_REQUIRED: { status: 403, retryable: false },
  INSUFFICIENT_BALANCE: { status: 409, retryable: false },
  EXPORT_NOT_READY: { status: 409, retryable: false },
  EXPORT_EXPIRED: { status: 410, retryable: false },
  EXPORT_SCOPE_CHANGED: { status: 403, retryable: false },
  REPORT_TIMEOUT: { status: 503, retryable: false },
  PERSON_MISMATCH: { status: 409, retryable: false },
  REPORT_BUILDING: { status: 503, retryable: true },
};
