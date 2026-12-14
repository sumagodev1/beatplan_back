import { z } from 'zod';
import { IsoDate, PageQuery } from './common.js';
import { Reason } from './tenants.js';

/**
 * Phase 3 — support access (time-boxed, reason-required, read-only, audited, revocable, visible to the Org Admin),
 * platform audit log, security events and release / maintenance history. docs/generated/PHASE3_CONTRACT.md §6.
 */
export const SupportGrantRequest = z
  .object({
    /** Grantee (SUPER_ADMIN or PLATFORM_SUPPORT user); default: the caller */
    platformUserId: z.uuid().optional(),
    durationMinutes: z.number().int().min(15).max(480).default(60),
    reason: Reason.pipe(z.string().min(10, 'Describe why access is needed (≥ 10 characters)')),
    ticketRef: z.string().trim().max(100).optional(),
  })
  .strict()
  .meta({ id: 'SupportGrantRequest' });

export const SupportGrantRow = z
  .object({
    id: z.uuid(),
    tenantId: z.uuid(),
    platformUserId: z.uuid(),
    platformUserName: z.string().nullable(),
    grantedBy: z.uuid(),
    scope: z.literal('READ_ONLY'),
    reason: z.string(),
    ticketRef: z.string().nullable(),
    startsAt: z.string(),
    expiresAt: z.string(),
    revokedAt: z.string().nullable(),
    revokedByType: z.string().nullable(),
    revokeReason: z.string().nullable(),
    lastUsedAt: z.string().nullable(),
    active: z.boolean(),
    createdAt: z.string(),
  })
  .meta({ id: 'SupportGrantRow' });
export const SupportGrantList = z.array(SupportGrantRow).meta({ id: 'SupportGrantList' });
export const SupportRevokeRequest = z.object({ reason: Reason }).strict().meta({ id: 'SupportRevokeRequest' });

export const SupportOverview = z
  .object({
    grant: SupportGrantRow,
    tenant: z.object({
      id: z.uuid(),
      code: z.string(),
      name: z.string(),
      status: z.string(),
      timezone: z.string(),
      configVersion: z.number().int(),
      entitlementVersion: z.number().int(),
    }),
    users: z.object({ total: z.number().int(), byStatus: z.record(z.string(), z.number().int()) }),
    devices: z.object({ active: z.number().int(), byPlatform: z.record(z.string(), z.number().int()) }),
    sessions: z.object({ active: z.number().int() }),
    sync: z.object({ operationsLast24h: z.number().int(), rejectedLast24h: z.number().int() }),
  })
  .meta({ id: 'SupportOverview' });

export const SupportUserRow = z
  .object({
    id: z.uuid(),
    employeeCode: z.string(),
    name: z.string(),
    /** Masked (last 4 digits) — support never sees full contact data */
    mobileMasked: z.string(),
    status: z.string(),
    lastLoginAt: z.string().nullable(),
  })
  .meta({ id: 'SupportUserRow' });
export const SupportUserList = z.array(SupportUserRow).meta({ id: 'SupportUserList' });

export const TenantAuditRow = z
  .object({
    id: z.uuid(),
    action: z.string(),
    entity: z.string(),
    entityId: z.string().nullable(),
    actorUserId: z.uuid().nullable(),
    reason: z.string().nullable(),
    createdAt: z.string(),
  })
  .meta({ id: 'TenantAuditRow' });
export const TenantAuditList = z.array(TenantAuditRow).meta({ id: 'TenantAuditList' });

// ── platform audit log / security events ──
export const PlatformAuditQuery = PageQuery.extend({
  action: z.string().trim().max(100).optional(),
  entity: z.string().trim().max(64).optional(),
  entityId: z.string().trim().max(100).optional(),
  tenantId: z.uuid().optional(),
  actorPlatformUserId: z.uuid().optional(),
  from: IsoDate.optional(),
  to: IsoDate.optional(),
});
export const PlatformAuditRow = z
  .object({
    id: z.uuid(),
    actorPlatformUserId: z.uuid().nullable(),
    actorName: z.string().nullable(),
    action: z.string(),
    entity: z.string(),
    entityId: z.string().nullable(),
    tenantId: z.uuid().nullable(),
    requestId: z.string().nullable(),
    ip: z.string().nullable(),
    reason: z.string().nullable(),
    before: z.unknown().nullable(),
    after: z.unknown().nullable(),
    metadata: z.unknown().nullable(),
    createdAt: z.string(),
  })
  .meta({ id: 'PlatformAuditRow' });
export const PlatformAuditList = z.array(PlatformAuditRow).meta({ id: 'PlatformAuditList' });

export const SecurityEventQuery = PageQuery.extend({
  type: z.string().trim().max(64).optional(),
  platformUserId: z.uuid().optional(),
  from: IsoDate.optional(),
  to: IsoDate.optional(),
});
export const SecurityEventRow = z
  .object({
    id: z.uuid(),
    platformUserId: z.uuid().nullable(),
    platformUserName: z.string().nullable(),
    type: z.string(),
    ip: z.string().nullable(),
    metadata: z.unknown().nullable(),
    createdAt: z.string(),
  })
  .meta({ id: 'SecurityEventRow' });
export const SecurityEventList = z.array(SecurityEventRow).meta({ id: 'SecurityEventList' });
