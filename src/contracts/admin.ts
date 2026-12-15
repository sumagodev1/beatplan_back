import { z } from 'zod';
import { LanguageLabels } from './common.js';

/** PHASE4_CONTRACT §3 — roles of the organization. */
export const ROLE_STATUSES = [
  'DRAFT',
  'PENDING_CHANNEL_CONFIRMATION',
  'ACTIVE',
  'RECONFIRMATION_REQUIRED',
  'INACTIVE',
] as const;
export const DATA_SCOPES = ['OWN', 'REPORTING_SUBTREE', 'TERRITORY_SUBTREE', 'ORG'] as const;
export const ROLE_CHANNEL_STATES = ['WEB', 'MOBILE', 'BOTH', 'NONE'] as const;

const RoleKey = z
  .string()
  .trim()
  .min(2)
  .max(64)
  .regex(/^[A-Z][A-Z0-9_]*$/, 'UPPER_SNAKE_CASE');
const RoleName = z.string().trim().min(1).max(100);
const Reason = z.string().trim().min(1).max(500);
const Version = z.number().int().min(1);
const PermissionKeys = z.array(z.string().trim().min(1).max(128)).max(500);
/**
 * Depth limit of a subtree scope (CR-002): 1 = direct reports only; null / omitted = the whole subtree. Only for
 * REPORTING_SUBTREE / TERRITORY_SUBTREE (else 400 VALIDATION_FAILED path scopeMaxDepth).
 */
const ScopeMaxDepth = z.number().int().min(1).max(20).nullable();

/** Per-permission data scope (CR-006): permission key → the broadest scope among the granting roles holding it. */
export const ScopesByPermission = z
  .record(
    z.string(),
    z.object({
      dataScope: z.enum(['OWN', 'REPORTING_SUBTREE', 'TERRITORY_SUBTREE', 'ORG']),
      maxDepth: z.number().int().nullable(),
    }),
  )
  .meta({ id: 'ScopesByPermission' });

export const AdminRoleRow = z
  .object({
    id: z.uuid(),
    key: z.string(),
    name: z.string(),
    description: z.string().nullable(),
    status: z.enum(ROLE_STATUSES),
    dataScope: z.enum(DATA_SCOPES),
    /** 1 = direct reports only (CR-002); null = whole subtree / not a subtree scope */
    scopeMaxDepth: z.number().int().nullable(),
    calculatedChannel: z.enum(ROLE_CHANNEL_STATES),
    confirmedChannel: z.enum(['WEB', 'MOBILE', 'BOTH']).nullable(),
    /** = confirmedChannel ?? 'NONE' (kept for the Phase 3 D1 role pickers) */
    channel: z.enum(ROLE_CHANNEL_STATES),
    confirmedAt: z.string().nullable(),
    /** User id of the Org Admin who confirmed the channel */
    confirmedBy: z.uuid().nullable(),
    isSystem: z.boolean(),
    templateKey: z.string().nullable(),
    policyPriority: z.number().int(),
    permissionCount: z.number().int(),
    userCount: z.number().int(),
    /** Number of policy paths this role overrides (0 = no role policy override) — saves a request per row */
    overrideCount: z.number().int(),
    version: z.number().int(),
    updatedAt: z.string(),
  })
  .meta({ id: 'AdminRoleRow' });
export const AdminRoleList = z.array(AdminRoleRow).meta({ id: 'AdminRoleList' });
export type AdminRoleRow = z.infer<typeof AdminRoleRow>;

export const AdminRoleDetail = AdminRoleRow.extend({
  permissionKeys: z.array(z.string()),
  /** Partial policy override of this role (§6); {} when none */
  policyOverrides: z.record(z.string(), z.unknown()),
}).meta({ id: 'AdminRoleDetail' });
export type AdminRoleDetail = z.infer<typeof AdminRoleDetail>;

export const RoleWriteResponse = AdminRoleDetail.extend({
  /** Sessions revoked because their user lost the channel they were opened on */
  revokedSessions: z.number().int(),
}).meta({ id: 'RoleWriteResponse' });

export const RoleCreateRequest = z
  .object({
    key: RoleKey,
    name: RoleName,
    description: z.string().trim().max(500).optional(),
    dataScope: z.enum(DATA_SCOPES),
    scopeMaxDepth: ScopeMaxDepth.optional(),
    permissionKeys: PermissionKeys,
    policyPriority: z.number().int().min(-1000).max(1000).optional(),
    reason: Reason,
  })
  .strict()
  .meta({ id: 'RoleCreateRequest' });
export const RoleFromTemplateRequest = z
  .object({
    templateKey: z.string().trim().min(1).max(64),
    key: RoleKey.optional(),
    name: RoleName.optional(),
    reason: Reason,
  })
  .strict()
  .meta({ id: 'RoleFromTemplateRequest' });
export const RoleCloneRequest = z
  .object({ key: RoleKey, name: RoleName, reason: Reason })
  .strict()
  .meta({ id: 'RoleCloneRequest' });
export const RoleUpdateRequest = z
  .object({
    name: RoleName.optional(),
    description: z.string().trim().max(500).nullable().optional(),
    dataScope: z.enum(DATA_SCOPES).optional(),
    scopeMaxDepth: ScopeMaxDepth.optional(),
    permissionKeys: PermissionKeys.optional(),
    policyPriority: z.number().int().min(-1000).max(1000).optional(),
    reason: Reason,
    version: Version,
  })
  .strict()
  .meta({ id: 'RoleUpdateRequest' });
export const RoleConfirmChannelRequest = z
  .object({ channel: z.enum(['WEB', 'MOBILE', 'BOTH']), reason: Reason, version: Version })
  .strict()
  .meta({ id: 'RoleConfirmChannelRequest' });
export const RoleDeactivateRequest = z
  .object({ reason: Reason, version: Version, reassignToRoleId: z.uuid().optional() })
  .strict()
  .meta({ id: 'RoleDeactivateRequest' });
export const RoleVersionedReasonRequest = z
  .object({ reason: Reason, version: Version })
  .strict()
  .meta({ id: 'RoleVersionedReasonRequest' });

export const RoleHistoryRow = z
  .object({
    id: z.uuid(),
    version: z.number().int(),
    action: z.string(),
    snapshot: z.record(z.string(), z.unknown()),
    actorUserId: z.uuid().nullable(),
    actorName: z.string().nullable(),
    reason: z.string().nullable(),
    createdAt: z.string(),
  })
  .meta({ id: 'RoleHistoryRow' });
export const RoleHistoryList = z.array(RoleHistoryRow).meta({ id: 'RoleHistoryList' });

export const RoleTemplateRow = z
  .object({
    key: z.string(),
    labels: LanguageLabels,
    descriptionLabels: LanguageLabels,
    dataScope: z.string(),
    scopeMaxDepth: z.number().int().nullable(),
    permissionKeys: z.array(z.string()),
    calculatedChannel: z.enum(ROLE_CHANNEL_STATES),
  })
  .meta({ id: 'RoleTemplateRow' });
export const RoleTemplateList = z.array(RoleTemplateRow).meta({ id: 'RoleTemplateList' });

export const RoleMatrix = z
  .object({
    permissions: z.array(z.string()),
    roles: z.array(
      z.object({
        id: z.uuid(),
        key: z.string(),
        name: z.string(),
        status: z.enum(ROLE_STATUSES),
        permissionKeys: z.array(z.string()),
      }),
    ),
  })
  .meta({ id: 'RoleMatrix' });
export const RoleDeleteResponse = z
  .object({ deleted: z.literal(true), id: z.uuid(), revokedSessions: z.number().int() })
  .meta({ id: 'RoleDeleteResponse' });

/** GET /admin/audit-logs (audit.log.view; export also audit.log.export) — filters, newest first (S04-819, J.2 #41). */
export const AdminAuditQuery = z.object({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
  /** Prefix match, e.g. `role.` or `user.roles_changed` */
  action: z.string().trim().max(100).optional(),
  entity: z.string().trim().max(64).optional(),
  entityId: z.string().trim().max(128).optional(),
  actorUserId: z.uuid().optional(),
  /** ISO date-times, inclusive `from`, exclusive `to` */
  from: z.iso.datetime({ offset: true }).optional(),
  to: z.iso.datetime({ offset: true }).optional(),
});
export const AdminAuditRow = z
  .object({
    id: z.uuid(),
    action: z.string(),
    entity: z.string(),
    entityId: z.string().nullable(),
    actorUserId: z.uuid().nullable(),
    actorName: z.string().nullable(),
    channel: z.string().nullable(),
    reason: z.string().nullable(),
    ip: z.string().nullable(),
    before: z.unknown().nullable(),
    after: z.unknown().nullable(),
    metadata: z.unknown().nullable(),
    createdAt: z.string(),
  })
  .meta({ id: 'AdminAuditRow' });
export const AdminAuditList = z.array(AdminAuditRow).meta({ id: 'AdminAuditList' });
