/**
 * Stable API error codes (BUILD_GUIDE H.1). Never rename or remove a code: released mobile builds depend on them.
 * INTERNAL_ERROR is the only addition (needed for unexpected 5xx; see docs/DECISIONS_LOG.md).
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
};
