import { z } from 'zod';
import { PageQuery } from './common.js';
import { AssetUrl, Branding, HexColor, Reason } from './tenants.js';

/**
 * Phase 3 — tenant branding, custom domains and configuration snapshots / rollback.
 * docs/generated/PHASE3_CONTRACT.md §5.
 */
export const ContrastWarningRow = z
  .object({ pair: z.string(), ratio: z.number(), required: z.number() })
  .meta({ id: 'ContrastWarning' });

export const BrandingUpdateRequest = z
  .object({
    primaryColor: HexColor.optional(),
    secondaryColor: HexColor.nullable().optional(),
    logoUrl: AssetUrl.nullable().optional(),
    appName: z.string().trim().min(1).max(40).nullable().optional(),
    reason: Reason,
  })
  .strict()
  .refine(
    (b) =>
      b.primaryColor !== undefined ||
      b.secondaryColor !== undefined ||
      b.logoUrl !== undefined ||
      b.appName !== undefined,
    'Nothing to change',
  )
  .meta({ id: 'BrandingUpdateRequest' });

export const BrandingResponse = z
  .object({
    branding: Branding,
    /** WCAG AA (4.5:1) contrast warnings against white text — advisory, the change is saved */
    warnings: z.array(ContrastWarningRow),
    configVersion: z.number().int(),
  })
  .meta({ id: 'BrandingResponse' });

// ── custom domains ──
const DomainName = z
  .string()
  .trim()
  .toLowerCase()
  .max(253)
  .regex(/^(?=.{4,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/, 'Expected a domain like example.com');

export const DomainRow = z
  .object({
    id: z.uuid(),
    domain: z.string(),
    status: z.enum(['PENDING', 'VERIFIED', 'FAILED']),
    verificationMethod: z.string(),
    /** DNS TXT record the customer must publish (shown until verified) */
    verificationRecord: z.object({ type: z.literal('TXT'), name: z.string(), value: z.string() }).nullable(),
    verifiedAt: z.string().nullable(),
    lastCheckedAt: z.string().nullable(),
    lastError: z.string().nullable(),
    createdAt: z.string(),
  })
  .meta({ id: 'DomainRow' });
export const DomainList = z.array(DomainRow).meta({ id: 'DomainList' });
export const DomainRemoveResponse = z
  .object({ id: z.uuid(), removed: z.literal(true) })
  .meta({ id: 'DomainRemoveResponse' });
export const DomainCreateRequest = z
  .object({ domain: DomainName, reason: Reason })
  .strict()
  .meta({ id: 'DomainCreateRequest' });

// ── configuration snapshots ──
export const SnapshotRow = z
  .object({
    configVersion: z.number().int(),
    changeType: z.string(),
    reason: z.string().nullable(),
    actorType: z.string(),
    actorId: z.uuid().nullable(),
    createdAt: z.string(),
    current: z.boolean(),
  })
  .meta({ id: 'SnapshotRow' });
export const SnapshotList = z.array(SnapshotRow).meta({ id: 'SnapshotList' });
export const SnapshotDetail = SnapshotRow.extend({
  /** Captured configuration: branding, policies, terminology, masters, workflows, roles (never business data) */
  data: z.record(z.string(), z.unknown()),
}).meta({ id: 'SnapshotDetail' });
export const SnapshotQuery = PageQuery;
export const RollbackRequest = z
  .object({
    reason: Reason,
    /** Required (true) when the preview reports securityChanges, else 409 CONFLICT SECURITY_CHANGES_REQUIRE_CONFIRMATION */
    confirmSecurityChanges: z.boolean().optional(),
  })
  .strict()
  .meta({ id: 'RollbackRequest' });
export const RollbackChangeRow = z
  .object({
    area: z.enum([
      'branding',
      'policies',
      'terminology',
      'masterLists',
      'masterValues',
      'workflows',
      'roles',
      'permissions',
    ]),
    /** branding / policies: top-level key; terminology / lists: key; values: listKey:code; workflows: key@version; roles: key */
    key: z.string(),
    /** null = absent / deleted */
    from: z.unknown(),
    to: z.unknown(),
  })
  .meta({ id: 'RollbackChange' });
export const RollbackPreviewResponse = z
  .object({
    version: z.number().int(),
    currentVersion: z.number().int(),
    changes: z.array(RollbackChangeRow),
    /** auth / device policy sections or role permissions / channel / existence change → confirmation required */
    securityChanges: z.boolean(),
    /** Items the rollback would keep instead of restoring (held roles, role keys now used by another role) */
    warnings: z.array(z.string()),
  })
  .meta({ id: 'RollbackPreviewResponse' });
export const RollbackResponse = z
  .object({
    restoredFromVersion: z.number().int(),
    /** New config version (a rollback is itself a new version; history is never rewritten) */
    configVersion: z.number().int(),
    restored: z.object({
      terminology: z.number().int(),
      masterLists: z.number().int(),
      masterValues: z.number().int(),
      workflows: z.number().int(),
      roles: z.number().int(),
      /** Role / employee policy overrides restored (Phase 4 review M12) */
      policyOverrides: z.number().int(),
    }),
    /** Sessions revoked because a restored role removed their channel (Phase 4 review L-4) */
    revokedSessions: z.number().int(),
    /** Items that could not be restored exactly (e.g. a role created later that still has users) */
    warnings: z.array(z.string()),
  })
  .meta({ id: 'RollbackResponse' });
