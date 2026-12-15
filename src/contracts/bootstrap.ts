import { z } from 'zod';
import { UserHierarchySummary } from './hierarchy.js';
import { ScopesByPermission } from './admin.js';
import { LanguageLabels } from './common.js';
import { MobileNavigation } from './rbac.js';

export const WORKFLOW_STATE_CATEGORIES = ['OPEN', 'IN_PROGRESS', 'DONE', 'CANCELLED'] as const;

export const WorkflowState = z
  .object({ code: z.string(), category: z.enum(WORKFLOW_STATE_CATEGORIES), labels: LanguageLabels })
  .meta({ id: 'WorkflowState' });
export const WorkflowTransition = z
  .object({ from: z.string(), to: z.string(), action: z.string() })
  .meta({ id: 'WorkflowTransition' });
export const WorkflowDefinition = z
  .object({ states: z.array(WorkflowState).min(1), transitions: z.array(WorkflowTransition) })
  .meta({ id: 'WorkflowDefinition' });
export type WorkflowDefinition = z.infer<typeof WorkflowDefinition>;

export const TenantPolicies = z
  .object({ allowOfflineAttendance: z.boolean(), visitRadiusMeters: z.number().int().positive() })
  .meta({ id: 'TenantPolicies' });
export type TenantPolicies = z.infer<typeof TenantPolicies>;

export const BootstrapResponse = z
  .object({
    user: z.object({ id: z.uuid(), name: z.string(), mobile: z.string(), employeeCode: z.string() }),
    tenant: z.object({
      id: z.uuid(),
      name: z.string(),
      code: z.string(),
      /** Phase 3: full tenant branding (primaryColor always set; platform default when the tenant has none) */
      branding: z.object({
        primaryColor: z.string(),
        secondaryColor: z.string().nullable(),
        logoUrl: z.string().nullable(),
        appName: z.string().nullable(),
      }),
      /** Re-fetch bootstrap when a response carries a higher config version */
      configVersion: z.number().int(),
      /** false when the subscription is expired / cancelled / missing / past its end + grace days (modules is then []) */
      subscriptionActive: z.boolean(),
    }),
    /** Enabled entitlement module keys (plan + add-ons + overrides); empty when the subscription has expired */
    modules: z.array(z.string()),
    /** Effective permission keys (union of the user's ACTIVE / RECONFIRMATION_REQUIRED roles, plan modules only) */
    permissions: z.array(z.string()),
    /** Phase 4 §8 */
    channels: z.array(z.enum(['WEB', 'MOBILE'])),
    /** Broadest scope — display only; filtering uses scopesByPermission (CR-006) */
    dataScope: z.enum(['OWN', 'REPORTING_SUBTREE', 'TERRITORY_SUBTREE', 'ORG']),
    scopesByPermission: ScopesByPermission,
    roles: z.array(z.object({ key: z.string(), name: z.string() })),
    /** tenants.authz_version (also in the device heartbeat) */
    authzVersion: z.number().int(),
    /** true until POST /mobile/me/location-disclosure; field sync operations are BLOCKED_BY_POLICY meanwhile */
    mustAcceptLocationDisclosure: z.boolean(),
    /** Platform setting location_disclosure.current_version: send it as textVersion when accepting (§11); null = any */
    locationDisclosure: z.object({ currentVersion: z.string().nullable() }),
    /** §8: mobile menu (permission + module filtered), max 4 tabs */
    navigation: MobileNavigation,
    /** Effective policy of the user (Organization → Role → Employee, §6), web field names e.g. attendance.offlineAllowed */
    policy: z.record(z.string(), z.record(z.string(), z.union([z.boolean(), z.number(), z.string()]))),
    /** Phase 1–3 flat policies derived from `policy` (kept for older app builds) */
    policies: TenantPolicies,
    workflows: z.object({ visit: WorkflowDefinition }),
    /** Phase 5: position in the reporting / territory tree (null = not placed), breadcrumb top → node itself */
    hierarchy: UserHierarchySummary,
  })
  .meta({ id: 'BootstrapResponse' });
export type BootstrapResponse = z.infer<typeof BootstrapResponse>;
