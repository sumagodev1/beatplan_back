import { z } from 'zod';
import { UnsentWork } from './unsent.js';
import { DeviceLimit, MeEmployeeProfile, ProfileCorrection } from './people.js';
import { UserHierarchySummary } from './hierarchy.js';
import { ScopesByPermission } from './admin.js';

export const OrgCode = z
  .string()
  .trim()
  .min(2)
  .max(32)
  .regex(/^[A-Za-z0-9_-]+$/)
  .transform((s) => s.toUpperCase());

/**
 * Indian mobile: 10 digits (country code handling is a later concern; see GAPS). Single definition used by the
 * request schemas AND by the password-login identifier lookup (mobile vs employee code vs e-mail).
 */
export const MOBILE_PATTERN = /^[6-9]\d{9}$/;
export const Mobile = z.string().trim().regex(MOBILE_PATTERN, 'Expected a 10-digit mobile number');

/**
 * `details.reason` of every 401 UNAUTHENTICATED raised by refresh and by the per-request session check (contract C4).
 * Clients use it to decide between a silent re-login and a security notice.
 */
export const UNAUTHENTICATED_REASONS = [
  'REFRESH_TOKEN_REUSE',
  'SESSION_REVOKED',
  'SESSION_EXPIRED',
  'TOKEN_INVALID',
] as const;
export const UnauthenticatedReason = z.enum(UNAUTHENTICATED_REASONS);
export type UnauthenticatedReason = z.infer<typeof UnauthenticatedReason>;
export const UnauthenticatedDetails = z
  .object({ reason: UnauthenticatedReason })
  .meta({ id: 'UnauthenticatedDetails' });

export const Email = z.string().trim().toLowerCase().pipe(z.email()).pipe(z.string().max(254));

export const LOGIN_METHODS = ['OTP', 'PASSWORD'] as const;
export const LoginMethod = z.enum(LOGIN_METHODS);
export type LoginMethod = z.infer<typeof LoginMethod>;

/** Technical login channels (platform behaviour). Role data uses WEB / MOBILE / BOTH. */
export const LOGIN_CHANNELS = ['WEB', 'MOBILE'] as const;
export const LoginChannel = z.enum(LOGIN_CHANNELS);
export type LoginChannel = z.infer<typeof LoginChannel>;

/** `{orgCode}` or `{email}` (the e-mail's domain is looked up in verified tenant_domains). */
export const DiscoverRequest = z
  .union([z.object({ orgCode: OrgCode }).strict(), z.object({ email: Email }).strict()])
  .meta({ id: 'DiscoverRequest' });
/** Keys are also the PASSWORD_POLICY_FAILED details.rules values. */
export const PasswordPolicyInfo = z
  .object({
    minLength: z.number().int(),
    upper: z.boolean(),
    lower: z.boolean(),
    digit: z.boolean(),
    special: z.boolean(),
  })
  .meta({ id: 'PasswordPolicyInfo' });
export const PASSWORD_RULES = ['minLength', 'upper', 'lower', 'digit', 'special'] as const;
export const PasswordPolicyFailedDetails = z
  .object({ rules: z.array(z.enum(PASSWORD_RULES)) })
  .meta({ id: 'PasswordPolicyFailedDetails' });
export const DiscoverResponse = z
  .object({
    tenantName: z.string(),
    orgCode: z.string(),
    loginMethods: z.array(LoginMethod),
    passwordPolicy: PasswordPolicyInfo,
    /** Phase 3: tenant branding for the login screens (platform default colour when the tenant has none) */
    branding: z.object({
      primaryColor: z.string(),
      secondaryColor: z.string().nullable(),
      logoUrl: z.string().nullable(),
      appName: z.string().nullable(),
    }),
    /** ISO 3166-1 alpha-2 country of the organization (phone number formatting) */
    country: z.string(),
  })
  .meta({ id: 'DiscoverResponse' });

export const OtpRequest = z.object({ orgCode: OrgCode, mobile: Mobile }).meta({ id: 'OtpRequest' });
export const OtpRequestResponse = z
  .object({ resendAfterSeconds: z.number().int(), expiresInSeconds: z.number().int() })
  .meta({ id: 'OtpRequestResponse' });

export const OtpResendRequest = OtpRequest.meta({ id: 'OtpResendRequest' });

export const OtpVerifyRequest = z
  .object({ orgCode: OrgCode, mobile: Mobile, otp: z.string().regex(/^\d{4,8}$/) })
  .meta({ id: 'OtpVerifyRequest' });

export const TokenResponse = z
  .object({ accessToken: z.string(), refreshToken: z.string(), expiresIn: z.number().int() })
  .meta({ id: 'TokenResponse' });
export type TokenResponse = z.infer<typeof TokenResponse>;

export const RefreshRequest = z.object({ refreshToken: z.string().min(10).max(512) }).meta({ id: 'RefreshRequest' });
export const LogoutRequest = RefreshRequest.meta({ id: 'LogoutRequest' });
export const LogoutResponse = z.object({ loggedOut: z.literal(true) }).meta({ id: 'LogoutResponse' });

export const DeviceRegisterRequest = z
  .object({
    deviceId: z.string().trim().min(8).max(128),
    platform: z.enum(['android', 'ios']),
    model: z.string().trim().max(128).optional(),
    osVersion: z.string().trim().max(64).optional(),
    appVersion: z.string().trim().max(32).optional(),
    appBuild: z.number().int().nonnegative().optional(),
    pushToken: z.string().max(512).optional(),
  })
  .meta({ id: 'DeviceRegisterRequest' });
export type DeviceRegisterRequest = z.infer<typeof DeviceRegisterRequest>;
export const DeviceRegisterResponse = z
  .object({ deviceId: z.string(), status: z.enum(['ACTIVE', 'REVOKED', 'BLOCKED']) })
  .meta({ id: 'DeviceRegisterResponse' });

export const Password = z.string().min(1).max(128);

export const PasswordLoginRequest = z
  .object({ orgCode: OrgCode, identifier: z.string().trim().min(3).max(254), password: Password })
  .meta({ id: 'PasswordLoginRequest' });
export const PasswordForgotRequest = z
  .object({ orgCode: OrgCode, mobile: Mobile })
  .meta({ id: 'PasswordForgotRequest' });
export const PasswordResetRequest = z
  .object({ orgCode: OrgCode, mobile: Mobile, otp: z.string().regex(/^\d{4,8}$/), newPassword: Password })
  .meta({ id: 'PasswordResetRequest' });
export const PasswordResetResponse = z.object({ reset: z.literal(true) }).meta({ id: 'PasswordResetResponse' });
export const PasswordChangeRequest = z
  .object({ currentPassword: Password, newPassword: Password })
  .meta({ id: 'PasswordChangeRequest' });
export const PasswordChangeResponse = z.object({ changed: z.literal(true) }).meta({ id: 'PasswordChangeResponse' });

export const MeResponse = z
  .object({
    user: z.object({
      id: z.uuid(),
      name: z.string(),
      mobile: z.string(),
      email: z.string().nullable(),
      employeeCode: z.string(),
      profileConfirmedAt: z.string().nullable(),
    }),
    tenant: z.object({
      id: z.uuid(),
      name: z.string(),
      orgCode: z.string(),
      status: z.string(),
      /** IANA time zone of the organization (tenants.timezone) — clients compute the organization day from it (§11.10) */
      timezone: z.string(),
      /** §11.9 (Phase 8 review): organization display formats, readable by every signed-in user */
      formats: z.object({
        timezone: z.string(),
        dateFormat: z.string(),
        timeFormat: z.string(),
        currency: z.string(),
        locale: z.string(),
        language: z.string(),
        distanceUnit: z.string(),
        weekStart: z.number().int(),
      }),
    }),
    /** Union of the confirmed channels of the user's ACTIVE / RECONFIRMATION_REQUIRED roles (F.6) */
    channels: z.array(LoginChannel),
    /** Granting roles only (DRAFT / PENDING / INACTIVE roles grant nothing) */
    roles: z.array(
      z.object({
        key: z.string(),
        name: z.string(),
        dataScope: z.enum(['OWN', 'REPORTING_SUBTREE', 'TERRITORY_SUBTREE', 'ORG']),
        scopeMaxDepth: z.number().int().nullable(),
      }),
    ),
    /** Effective permission keys (union of granting roles, modules of the plan only) — Phase 4 */
    permissions: z.array(z.string()),
    /** Broadest scope over the granting roles — for display only; filtering uses scopesByPermission (CR-006) */
    dataScope: z.enum(['OWN', 'REPORTING_SUBTREE', 'TERRITORY_SUBTREE', 'ORG']),
    /** Per-permission data scope (CR-006): key → { dataScope, maxDepth } */
    scopesByPermission: ScopesByPermission,
    /** tenants.authz_version — re-read me / bootstrap when it changes */
    authzVersion: z.number().int(),
    /** Phase 5: position in the reporting / territory tree (null = not placed), breadcrumb top → node itself */
    hierarchy: UserHierarchySummary,
    /** Phase 7: HR profile (department, designation, grade, employment type, joining date), primary team and
     * territory today, manager, open correction request */
    employeeProfile: MeEmployeeProfile,
  })
  .meta({ id: 'MeResponse' });
export type MeResponse = z.infer<typeof MeResponse>;

export const SessionInfo = z
  .object({
    id: z.uuid(),
    channel: LoginChannel,
    deviceId: z.string().nullable().optional(),
    createdAt: z.string(),
    lastUsedAt: z.string().nullable(),
    ip: z.string().nullable(),
    userAgent: z.string().nullable(),
    current: z.boolean(),
  })
  .meta({ id: 'SessionInfo' });
export const SessionList = z.array(SessionInfo).meta({ id: 'SessionList' });
export const RevokedResponse = z.object({ revoked: z.literal(true) }).meta({ id: 'RevokedResponse' });

// ── Devices (contract §4) ──
export const DeviceHeartbeatRequest = z
  .object({
    appVersion: z.string().trim().max(32),
    appBuild: z.number().int().nonnegative(),
    osVersion: z.string().trim().max(64).optional(),
    pushToken: z.string().max(512).optional(),
    batteryLevel: z.number().int().min(0).max(100).optional(),
    locationPermission: z.string().trim().max(32).optional(),
    /** P11-C51 */
    unsent: UnsentWork.optional().catch(undefined),
  })
  .meta({ id: 'DeviceHeartbeatRequest' });
export type DeviceHeartbeatRequest = z.infer<typeof DeviceHeartbeatRequest>;
export const DeviceHeartbeatResponse = z
  .object({
    status: z.enum(['ACTIVE', 'REVOKED']),
    wipe: z.boolean(),
    configurationVersion: z.number().int(),
    /** Tenant settings version; a change means bootstrap (branding, policies, terminology) should be re-fetched. */
    tenantConfigVersion: z.number().int(),
    /** Phase 4: tenants.authz_version — a change means permissions / channels / navigation changed (re-fetch bootstrap) */
    authzVersion: z.number().int(),
    serverTime: z.string(),
  })
  .meta({ id: 'DeviceHeartbeatResponse' });

/** Phase 4 §7: background-location disclosure acceptance (mobile). */
export const LocationDisclosureRequest = z
  .object({
    /** P11-C82: the person this belongs to. Only compared: anybody else signed in → 409 PERSON_MISMATCH */
    forUserId: z.uuid().optional(),
    accepted: z.literal(true),
    textVersion: z.string().trim().min(1).max(64),
    /** P11-K37: when the person agreed, by the phone's clock (offline consent). Never refuses the consent */
    deviceAcceptedAt: z.iso.datetime({ offset: true }).optional(),
  })
  .strict()
  .meta({ id: 'LocationDisclosureRequest' });
export const LocationDisclosureResponse = z
  .object({
    acceptedAt: z.string(),
    textVersion: z.string(),
    /** the phone's own clock (unverified); null = not sent or not believable */
    deviceAcceptedAt: z.string().nullable(),
  })
  .meta({ id: 'LocationDisclosureResponse' });

export const ProfileConfirmRequest = z
  .object({
    /** P11-C82: the person this belongs to. Only compared: anybody else signed in → 409 PERSON_MISMATCH */
    forUserId: z.uuid().optional(),
    name: z.string().trim().min(1).max(120).optional(),
    email: Email.optional(),
    /**
     * Phase 7: "something is wrong" — the employee confirms and asks HR to fix these fields (e.g. designationCode,
     * territory, manager). Stored on the employee profile as an OPEN correction request (admin list filter
     * correctionOpen=true; closed by POST /admin/employees/:id/correction/resolve).
     */
    correction: z
      .object({
        fields: z.array(z.string().trim().min(1).max(64)).min(1).max(20),
        note: z.string().trim().max(1000).nullish(),
      })
      .optional(),
    /** P11-K38: the phone's id of this confirmation (new per confirmation, the same on every repetition) */
    clientId: z.uuid().optional(),
    /** P11-K37: when the person confirmed, by the phone's clock */
    deviceConfirmedAt: z.iso.datetime({ offset: true }).optional(),
  })
  .meta({ id: 'ProfileConfirmRequest' });
export const ProfileConfirmResponse = z
  .object({
    profileConfirmedAt: z.string(),
    /** the phone's own clock (unverified); null = not sent or not believable */
    deviceConfirmedAt: z.string().nullable(),
    correctionRequest: ProfileCorrection.nullable(),
  })
  .meta({ id: 'ProfileConfirmResponse' });

export const AdminDevice = z
  .object({
    id: z.uuid(),
    user: z.object({ id: z.uuid(), name: z.string(), employeeCode: z.string() }),
    platform: z.enum(['android', 'ios']),
    model: z.string().nullable(),
    osVersion: z.string().nullable(),
    appVersion: z.string().nullable(),
    appBuild: z.number().int().nullable(),
    status: z.enum(['ACTIVE', 'REVOKED', 'BLOCKED']),
    lastSeenAt: z.string().nullable(),
    createdAt: z.string(),
    revokedAt: z.string().nullable(),
    revokeReason: z.string().nullable(),
    /** A remote wipe is pending / was ordered with the revoke (cleared by reactivate). */
    wipeRequested: z.boolean(),
    /** Effective limit of this device's person (role / employee overrides and the plan included) */
    deviceLimit: DeviceLimit,
  })
  .meta({ id: 'AdminDevice' });
export const AdminDeviceList = z.array(AdminDevice).meta({ id: 'AdminDeviceList' });
export const AdminDeviceQuery = z.object({
  userId: z.uuid().optional(),
  status: z.enum(['ACTIVE', 'REVOKED', 'BLOCKED']).optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
});
export const DeviceRevokeRequest = z
  .object({ reason: z.string().trim().min(1).max(500), wipe: z.boolean() })
  .meta({ id: 'DeviceRevokeRequest' });
export const DeviceReactivateRequest = z
  .object({ reason: z.string().trim().min(1).max(500) })
  .meta({ id: 'DeviceReactivateRequest' });
export const SessionRevokeRequest = z
  .object({ reason: z.string().trim().min(1).max(500) })
  .meta({ id: 'SessionRevokeRequest' });

export const LoginHistoryEntry = z
  .object({
    id: z.uuid(),
    identifier: z.string(),
    method: z.string(),
    channel: z.string(),
    success: z.boolean(),
    failureReason: z.string().nullable(),
    ip: z.string().nullable(),
    userAgent: z.string().nullable(),
    deviceId: z.string().nullable(),
    createdAt: z.string(),
  })
  .meta({ id: 'LoginHistoryEntry' });
export const LoginHistoryList = z.array(LoginHistoryEntry).meta({ id: 'LoginHistoryList' });

export const AdminSession = z
  .object({
    id: z.uuid(),
    userId: z.uuid(),
    user: z.object({ id: z.uuid(), name: z.string(), employeeCode: z.string() }),
    channel: LoginChannel,
    deviceId: z.string().nullable(),
    method: z.string().nullable(),
    createdAt: z.string(),
    lastUsedAt: z.string().nullable(),
    ip: z.string().nullable(),
    userAgent: z.string().nullable(),
  })
  .meta({ id: 'AdminSession' });
export const AdminSessionList = z.array(AdminSession).meta({ id: 'AdminSessionList' });
