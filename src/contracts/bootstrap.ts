import { BootstrapTeam } from './monitoring.js';
import { z } from 'zod';
import { BootstrapCalendar, BootstrapOrgSettings } from './org-setup.js';
import { UserHierarchySummary } from './hierarchy.js';
import { ScopesByPermission } from './admin.js';
import { LanguageLabels } from './common.js';
import { TrackingConfig } from './tracking.js';
import { MobileNavigation } from './rbac.js';

export const WORKFLOW_STATE_CATEGORIES = ['OPEN', 'IN_PROGRESS', 'DONE', 'CANCELLED'] as const;

const WfCode = z.string().regex(/^[A-Z][A-Z0-9_]{0,63}$/, 'UPPER_SNAKE_CASE');
const WfAction = z.string().regex(/^[a-z][a-z0-9_]{0,63}$/, 'lower_snake_case');
/**
 * Workflow definition (PHASE6_CONTRACT §4 / §11.5). The Phase 1 shape (code / category / labels; from / to / action)
 * plus optional engine fields — older clients ignore them. A transition = one `from` state + `action`; the same action
 * from several states is several transitions.
 */
export const WorkflowEvidence = z
  .object({
    photo: z.boolean().optional(),
    gps: z.boolean().optional(),
    signature: z.boolean().optional(),
    comment: z.boolean().optional(),
    /** Published form key whose values must be sent (formValues) */
    form: z.string().max(64).optional(),
  })
  .strict()
  .meta({ id: 'WorkflowEvidence' });
/**
 * Who a side effect addresses: a role relative to the record (never a user id — ids would cross organizations and
 * bypass scope, PHASE6_CONTRACT §11.8).
 */
const SideEffectAudience = z.enum(['OWNER', 'ACTOR', 'MANAGER']);
const TemplateKey = z.string().regex(/^[a-z][a-z0-9_.]{1,79}$/, 'template key (lower case, dots)');
/**
 * Side effects (strict per type, §11.8). `webhook` names a registered endpoint of the organization by id (the
 * endpoint registry + SSRF guard come with integrations, Phase 12: until then publishing one is refused with
 * WEBHOOK_NOT_AVAILABLE). Raw URLs and user ids are never accepted.
 */
export const WorkflowSideEffect = z
  .discriminatedUnion('type', [
    z
      .object({
        type: z.literal('notify'),
        config: z.object({ to: SideEffectAudience, template: TemplateKey }).strict(),
      })
      .strict(),
    z
      .object({
        type: z.literal('createTask'),
        config: z
          .object({
            title: z.string().trim().min(1).max(200),
            assignTo: SideEffectAudience,
            dueInHours: z.number().int().min(1).max(8760).optional(),
          })
          .strict(),
      })
      .strict(),
    z
      .object({ type: z.literal('startSla'), config: z.object({ hours: z.number().int().min(1).max(8760) }).strict() })
      .strict(),
    z.object({ type: z.literal('webhook'), config: z.object({ endpointId: z.uuid() }).strict() }).strict(),
  ])
  .meta({ id: 'WorkflowSideEffect' });
export type WorkflowSideEffect = z.infer<typeof WorkflowSideEffect>;
export const WorkflowState = z
  .object({
    code: WfCode,
    category: z.enum(WORKFLOW_STATE_CATEGORIES),
    labels: LanguageLabels,
    /** #RRGGBB */
    color: z
      .string()
      .regex(/^#[0-9a-fA-F]{6}$/)
      .optional(),
    /** Exactly one initial state (none = the first state, Phase 1 definitions) */
    initial: z.boolean().optional(),
    /** Terminal states have no outgoing transitions */
    terminal: z.boolean().optional(),
    /**
     * Entry / exit actions (S01-528, §11.9): side effects queued whenever a record ENTERS / LEAVES this state through
     * any transition (applied, approved, or rejected to `rejectTo`) — order: from.onExit → transition.sideEffects →
     * to.onEnter. Not run when a record is created in the initial state. Same strict per-type configs as transitions.
     */
    onEnter: z.array(WorkflowSideEffect).max(10).optional(),
    onExit: z.array(WorkflowSideEffect).max(10).optional(),
  })
  .meta({ id: 'WorkflowState' });
export const WorkflowTransition = z
  .object({
    from: WfCode,
    to: WfCode,
    action: WfAction,
    labels: LanguageLabels.optional(),
    /** Any-of permission keys; none = entity.<key>.update */
    permissions: z.array(z.string().max(120)).max(20).optional(),
    /** JSONLogic over { record, state, actor: { id }, today, $ctx } ($ctx: §11.1) */
    guard: z.unknown().optional(),
    evidence: WorkflowEvidence.optional(),
    /** A comment is mandatory (e.g. reject / return) */
    reasonRequired: z.boolean().optional(),
    sideEffects: z.array(WorkflowSideEffect).max(10).optional(),
    /** Approval rule key bound to this transition (§11.6); rules may also match by entity + action */
    approvalRule: z.string().max(64).optional(),
    /** Where the record goes when the approval is rejected (default: stays in `from`) */
    rejectTo: WfCode.optional(),
    /**
     * Review fix (§11.12): the action may carry per-item approved amounts (expense claims). Omitted = true only for the
     * action `approve` (the seeded default), false otherwise.
     */
    allowsItemAdjustments: z.boolean().optional(),
  })
  .meta({ id: 'WorkflowTransition' });
export const WorkflowDefinition = z
  .object({ states: z.array(WorkflowState).min(1).max(50), transitions: z.array(WorkflowTransition).max(200) })
  .meta({ id: 'WorkflowDefinition' });
export type WorkflowDefinition = z.infer<typeof WorkflowDefinition>;

export const TenantPolicies = z
  .object({ allowOfflineAttendance: z.boolean(), visitRadiusMeters: z.number().int().positive() })
  .meta({ id: 'TenantPolicies' });
export type TenantPolicies = z.infer<typeof TenantPolicies>;

/**
 * Simulator H3: what Complete will ask for, so the phone can warn BEFORE the user taps it (the server stays the judge).
 * Organization / role / employee policy `visit.*`, then per purpose (visit_purpose master metadata overrides).
 */
export const VisitPurposeRule = z
  .object({
    code: z.string(),
    /** photos needed (null = policy: visit.photoRequired → 1) */
    photoMin: z.number().int().nullable(),
    signatureRequired: z.boolean().nullable(),
    formRequired: z.boolean(),
    formKey: z.string().nullable(),
    outcomeRequired: z.boolean(),
    /** null = policy visit.minDurationMin */
    minDurationMin: z.number().int().nullable(),
  })
  .meta({ id: 'VisitPurposeRule' });
export const BootstrapVisitRules = z
  .object({
    minDurationMin: z.number().int(),
    /** BLOCK = Complete refused under the minimum (VALIDATION_FAILED MIN_DURATION); FLAG = SHORT_DURATION flag */
    shortDurationAction: z.enum(['BLOCK', 'FLAG']),
    photoRequired: z.boolean(),
    signatureRequired: z.boolean(),
    /** photo / signature misses: BLOCK = EVIDENCE_REQUIRED, FLAG = completed with EVIDENCE_MISSING */
    evidenceMissingAction: z.enum(['BLOCK', 'FLAG']),
    purposes: z.array(VisitPurposeRule),
  })
  .meta({ id: 'BootstrapVisitRules' });

/**
 * CLIENT_IDS: `clientId` on task comments and the profile confirmation, `operationId` of issue comments kept for good.
 * DEVICE_CONSENT_TIME: `deviceAcceptedAt` on both consent routes, `deviceConfirmedAt` on the profile confirmation.
 * UNSENT_COUNTS: `unsent` in the device heartbeat and the sync push (P11-C51).
 * FOR_USER_ID: `forUserId` on everything a phone keeps and sends later (P11-C82): position batches, the sync push, the
 *  start of an upload, both consents, the answer about route sharing, the profile confirmation and task comments.
 * LATE_SHIFT_CHECK_IN: a check-in after midnight may be dated the day on which its overnight shift began, also when the
 * day close has already written that day ABSENT (P11-B183).
 */
export const SERVER_CAPABILITIES = [
  'CLIENT_IDS',
  'DEVICE_CONSENT_TIME',
  'UNSENT_COUNTS',
  'FOR_USER_ID',
  'LATE_SHIFT_CHECK_IN',
] as const;

export const BootstrapForm = z
  .object({
    key: z.string(),
    version: z.number().int(),
    purpose: z.string(),
    updatedAt: z.string(),
  })
  .meta({ id: 'BootstrapForm' });

export const BootstrapResponse = z
  .object({
    user: z.object({ id: z.uuid(), name: z.string(), mobile: z.string(), employeeCode: z.string() }),
    tenant: z.object({
      id: z.uuid(),
      name: z.string(),
      code: z.string(),
      /** IANA time zone of the organization (tenants.timezone) — the phone computes the organization day from it (§11.10) */
      timezone: z.string(),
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
    /** published workflows the phone needs offline; task / expense_claim only when the module is on (Phase 9) */
    workflows: z.object({
      visit: WorkflowDefinition,
      task: WorkflowDefinition.optional(),
      expense_claim: WorkflowDefinition.optional(),
    }),
    /** Version of the visit workflow in `workflows.visit`; a visit's own version is `VisitRecord.workflowVersion` */
    workflowVersions: z.object({ visit: z.number().int() }).optional(),
    /**
     * Older versions, newest first: those that the user's own open and running visits still use (work under way stays on
     * its version), and for every state that the newest version does not know the last one that has it (at most 10), so
     * that a visit of somebody else, which names only its code, can be shown (P11-B221): look the code up in
     * `workflows.visit`, then here in this order. An own visit with a version in neither place: read the bootstrap again.
     */
    olderWorkflows: z
      .object({ visit: z.array(z.object({ version: z.number().int(), definition: WorkflowDefinition })) })
      .optional(),
    /** Phase 5: position in the reporting / territory tree (null = not placed), breadcrumb top → node itself */
    hierarchy: UserHierarchySummary,
    /** Phase 7 §1: organization settings needed offline */
    orgSettings: BootstrapOrgSettings,
    /** Phase 7 §1: the user's calendar today (shifts, weekly offs, holidays ±1 year); null = none configured */
    calendar: BootstrapCalendar.nullable(),
    /** Phase 9 §5.1: GET /mobile/tracking/config at bootstrap time; null = module gps_tracking off or no mobile.tracking gate */
    tracking: TrackingConfig.nullable().optional(),
    /** Simulator H3: visit completion requirements (evidence + minimum duration); optional for older clients */
    visitRules: BootstrapVisitRules.optional(),
    /** Phase 9 (§10.1): whether the user leads anyone (reports-to chain); optional for older clients */
    team: BootstrapTeam.optional(),
    /**
     * Phase 10 (PHASE10_CONTRACT §7.3): published forms the user may fill on the phone, to prefetch for offline use
     * (`GET /forms/:key/published`; refetch when `version` / `updatedAt` moved). visit / task / claim forms with their
     * module on; custom forms with form.submission.create; entity forms with entity.<key>.view. Optional.
     */
    forms: z.array(BootstrapForm).optional(),
    /**
     * Phase 11: what this server accepts beyond the first version of a request, so that a newer app also works with an
     * older server (strict requests refuse unknown fields). Missing = none. An app ignores names it does not know.
     */
    capabilities: z.array(z.string()).optional(),
  })
  .meta({ id: 'BootstrapResponse' });
export type BootstrapResponse = z.infer<typeof BootstrapResponse>;
