import { z } from 'zod';
import { IsoDate, LanguageLabels } from './common.js';
import { EntityKey } from './entities.js';

/** PHASE6_CONTRACT §5 / §11.6 — approval rules (studio), requests, inbox, actions, delegations. */
const Reason = z.string().trim().min(1).max(500);
export const RuleKey = z.string().regex(/^[a-z][a-z0-9_]{1,63}$/, 'lower_snake_case, 2–64 characters');

export const ApprovalRoute = z
  .discriminatedUnion('type', [
    /** N levels up the requester's primary node (back traversal of the closure; further up when nobody is there) */
    z.object({ type: z.literal('LEVELS_UP'), levels: z.number().int().min(1).max(15) }).strict(),
    /** Nearest ancestor node holding a person with this role */
    z.object({ type: z.literal('ROLE_AT_ANCESTOR'), roleKey: z.string().min(1).max(64) }).strict(),
    /** Named people */
    z.object({ type: z.literal('USERS'), userIds: z.array(z.uuid()).min(1).max(20) }).strict(),
  ])
  .meta({ id: 'ApprovalRoute' });

export const ApprovalStepDef = z
  .object({
    route: ApprovalRoute,
    mode: z.enum(['ANY', 'ALL']).default('ANY'),
    /** Due after this many hours (null = no SLA) */
    slaHours: z
      .number()
      .min(0.25)
      .max(24 * 60)
      .nullish(),
    /** Reminders this many hours after the step started (ascending) */
    reminderHours: z
      .array(
        z
          .number()
          .min(0.25)
          .max(24 * 60),
      )
      .max(5)
      .default([]),
    /** When the SLA passes: approvers one level higher, the Org Admins, or reminders only */
    escalation: z.enum(['NEXT_LEVEL', 'ORG_ADMIN', 'NONE']).default('NEXT_LEVEL'),
  })
  .strict()
  .meta({ id: 'ApprovalStepDef' });

export const ApprovalRuleDefinition = z
  .object({
    /** Transition actions that trigger the rule (a transition may also bind a rule by key: approvalRule) */
    triggerActions: z
      .array(z.string().regex(/^[a-z][a-z0-9_]{0,63}$/))
      .max(20)
      .default([]),
    /** JSONLogic over the record data (+ record, state, requester { id }, today); absent = always */
    condition: z.unknown().optional(),
    /** Higher wins when several rules match */
    priority: z.number().int().min(-1000).max(1000).default(0),
    treeKey: z.string().max(64).default('ORG_REPORTING'),
    /**
     * 1…N levels (CR-004): at most the plan limit `max_approval_levels` (default 5; checked at save / publish → 409
     * QUOTA_EXCEEDED { key, limit, used }); 15 is the absolute ceiling.
     */
    steps: z.array(ApprovalStepDef).min(1).max(15),
    delegationAllowed: z.boolean().default(true),
    /** FORBIDDEN: the requester is never an approver of their own request */
    selfApproval: z.enum(['FORBIDDEN', 'ALLOWED']).default('FORBIDDEN'),
  })
  .strict()
  .meta({ id: 'ApprovalRuleDefinition' });
export type ApprovalRuleDefinition = z.output<typeof ApprovalRuleDefinition>;

export const ApprovalRuleCreateRequest = z
  .object({
    key: RuleKey,
    labels: LanguageLabels,
    entityKey: EntityKey,
    definition: ApprovalRuleDefinition,
    reason: Reason,
  })
  .strict()
  .meta({ id: 'ApprovalRuleCreateRequest' });

export const ApprovalRuleUpdateRequest = z
  .object({
    labels: LanguageLabels.optional(),
    definition: ApprovalRuleDefinition.optional(),
    version: z.number().int().min(1),
    reason: Reason,
  })
  .strict()
  .meta({ id: 'ApprovalRuleUpdateRequest' });

export const ApprovalRulePublishRequest = z
  .object({ version: z.number().int().min(1), reason: Reason })
  .strict()
  .meta({ id: 'ApprovalRulePublishRequest' });
export const ApprovalRuleStatusRequest = ApprovalRulePublishRequest.meta({ id: 'ApprovalRuleStatusRequest' });

export const ApprovalRuleSummary = z
  .object({
    id: z.uuid(),
    key: z.string(),
    labels: LanguageLabels,
    entityKey: z.string(),
    status: z.enum(['DRAFT', 'ACTIVE', 'INACTIVE']),
    publishedVersion: z.number().int().nullable(),
    hasDraftChanges: z.boolean(),
    priority: z.number().int(),
    triggerActions: z.array(z.string()),
    pendingRequests: z.number().int(),
    version: z.number().int(),
    updatedAt: z.string(),
  })
  .meta({ id: 'ApprovalRuleSummary' });
export const ApprovalRuleSummaryList = z.array(ApprovalRuleSummary).meta({ id: 'ApprovalRuleSummaryList' });
export const ApprovalRuleDetail = ApprovalRuleSummary.extend({
  /**
   * Non-blocking draft checks (L12): UNKNOWN_ACTION (a trigger action no transition of the entity's workflow has),
   * UNKNOWN_FIELD (a condition variable that is no field of the entity).
   */
  warnings: z.array(
    z.object({ path: z.string(), code: z.string(), params: z.record(z.string(), z.unknown()).optional() }),
  ),
  draft: ApprovalRuleDefinition,
  published: ApprovalRuleDefinition.nullable(),
  versions: z.array(
    z.object({
      version: z.number().int(),
      publishedAt: z.string(),
      publishedBy: z.uuid().nullable(),
      reason: z.string(),
    }),
  ),
}).meta({ id: 'ApprovalRuleDetail' });

/** Why a person is an approver: code + params (clients render the sentence). */
export const ApproverReason = z
  .object({
    /** LEVELS_UP | ROLE_AT_ANCESTOR | USERS | FALLBACK_ORG_ADMIN | DELEGATED | ESCALATED | REROUTED */
    code: z.string(),
    params: z.record(z.string(), z.unknown()),
  })
  .meta({ id: 'ApproverReason' });

export const RuleTestRequest = z
  .object({
    entityKey: EntityKey,
    /** Transition action */
    transition: z.string().min(1).max(64),
    /** Sample record data */
    record: z.record(z.string(), z.unknown()).default({}),
    state: z.string().max(64).nullish(),
    requesterUserId: z.uuid(),
    /** Sample record owner (default: the requester) and node (entities linked to a tree): the scope approvers must cover */
    ownerUserId: z.uuid().optional(),
    nodeId: z.uuid().optional(),
    /** Test this rule's DRAFT (default: the published rules as they run) */
    ruleKey: RuleKey.optional(),
  })
  .strict()
  .meta({ id: 'ApprovalRuleTestRequest' });

export const RuleTestResult = z
  .object({
    matched: z
      .object({ ruleKey: z.string(), version: z.number().int().nullable(), priority: z.number().int() })
      .nullable(),
    candidates: z.array(
      z.object({
        ruleKey: z.string(),
        matched: z.boolean(),
        /** MATCHED | TRIGGER_MISMATCH | CONDITION_FALSE | CONDITION_ERROR | LOWER_PRIORITY */
        reason: z.string(),
      }),
    ),
    requester: z.object({
      id: z.uuid(),
      name: z.string(),
      nodeId: z.uuid().nullable(),
      nodeName: z.string().nullable(),
    }),
    steps: z.array(
      z.object({
        index: z.number().int(),
        mode: z.enum(['ANY', 'ALL']),
        slaHours: z.number().nullable(),
        approvers: z.array(z.object({ userId: z.uuid(), name: z.string(), via: z.string(), reason: ApproverReason })),
      }),
    ),
  })
  .meta({ id: 'ApprovalRuleTestResult' });

// ───────────────────────────── requests / inbox ─────────────────────────────

export const APPROVAL_STATUSES = ['PENDING', 'APPROVED', 'REJECTED', 'RETURNED', 'CANCELLED'] as const;
const UserRef = z.object({ id: z.uuid(), name: z.string() });

export const ApprovalInboxQuery = z
  .object({
    /** mine (default: waiting for my decision, as approver or delegate) | delegated (only delegated to me) |
     *  requested (I asked) | decided (I approved / rejected / returned) */
    box: z.enum(['mine', 'delegated', 'requested', 'decided']).default('mine'),
    entityKey: EntityKey.optional(),
    status: z.enum(APPROVAL_STATUSES).optional(),
    overdue: z
      .enum(['true', 'false'])
      .transform((v) => v === 'true')
      .optional(),
    limit: z.coerce.number().int().min(1).max(200).default(50),
    cursor: z.string().max(200).optional(),
  })
  .strict();

export const ApprovalFacts = z
  .object({
    leaveTypeCode: z.string().nullable(),
    from: z.string().nullable(),
    to: z.string().nullable(),
    date: z.string().nullable(),
    days: z.number().nullable(),
    kindCode: z.string().nullable(),
    reasonCode: z.string().nullable(),
    categoryCode: z.string().nullable(),
    /** visit_purpose (unplanned visit) */
    purposeCode: z.string().nullable(),
    dueAt: z.string().nullable(),
    number: z.string().nullable(),
  })
  .meta({ id: 'ApprovalFacts' });
export const ApprovalInboxItem = z
  .object({
    id: z.uuid(),
    title: z.string(),
    entityKey: z.string(),
    recordId: z.uuid(),
    action: z.string(),
    fromState: z.string().nullable(),
    toState: z.string().nullable(),
    status: z.enum(APPROVAL_STATUSES),
    requester: UserRef,
    ruleKey: z.string(),
    step: z.object({
      index: z.number().int(),
      count: z.number().int(),
      mode: z.enum(['ANY', 'ALL']),
      dueAt: z.string().nullable(),
      overdue: z.boolean(),
    }),
    /** My part in the current step (null: requested / decided boxes when not an approver now) */
    mine: z.object({ via: z.string(), delegatedFrom: UserRef.nullable() }).nullable(),
    /** Request version: send it with actions */
    version: z.number().int(),
    createdAt: z.string(),
    updatedAt: z.string(),
    /** Display labels (Phase 7, carried-in GAPS): entity, transition, states (workflow version of the request), rule */
    entityLabels: LanguageLabels,
    actionLabels: LanguageLabels,
    fromStateLabels: LanguageLabels,
    toStateLabels: LanguageLabels,
    ruleLabels: LanguageLabels,
    /**
     * Phase 9 (§9): period the request covers (plan, plan change, leave, claim, correction…; from the submitted
     * snapshot), amount (claims), and whose request it is (the record owner, else the requester).
     */
    period: z.object({ start: z.string(), end: z.string(), label: z.string() }).nullable(),
    amount: z.object({ value: z.number(), currency: z.string() }).nullable(),
    subject: UserRef.nullable(),
    /**
     * Structured subject (mobile ask 2026-12-22): render with masters, terminology and the organization's formats —
     * never parse `title`. Codes are master codes (`leaveTypeCode` → leave_type, `kindCode` → the correction kind,
     * `reasonCode` → its reason list, `categoryCode` → task_category); dates are ISO days, `dueAt` ISO date-time.
     * Absent facts are null. `entityLabels` names the record type in every locale.
     */
    facts: ApprovalFacts,
    /**
     * Simulator part 2: the parts `title` is made of, so clients compose a localized title (entityLabels + person +
     * period / facts formatted in the organization's locale) instead of showing `title` (kept for old clients).
     * `text` is a title the person typed (task, claim, record) — null when the title is only derived parts.
     */
    titleParts: z
      .object({
        personName: z.string().nullable(),
        customerName: z.string().nullable(),
        number: z.string().nullable(),
        /** DAY | WEEK | MONTH for plans, RANGE for other periods, null without a period */
        periodKind: z.enum(['DAY', 'WEEK', 'MONTH', 'RANGE']).nullable(),
        text: z.string().nullable(),
      })
      .meta({ id: 'ApprovalTitleParts' }),
  })
  .meta({ id: 'ApprovalInboxItem' });
export const ApprovalInboxList = z.array(ApprovalInboxItem).meta({ id: 'ApprovalInboxList' });
/** §11.10.3 — badge counts (same rows as box=mine / box=delegated / box=mine&overdue=true) */
export const ApprovalInboxCount = z
  .object({
    /** Pending requests waiting for my decision on their current step (delegated ones included) */
    mine: z.number().int(),
    /** Subset of `mine` that reached me through a delegation */
    delegated: z.number().int(),
    /** Subset of `mine` whose current step is past its due time */
    overdue: z.number().int(),
  })
  .meta({ id: 'ApprovalInboxCount' });

export const ApprovalStepView = z
  .object({
    index: z.number().int(),
    mode: z.enum(['ANY', 'ALL']),
    status: z.string(),
    startedAt: z.string().nullable(),
    dueAt: z.string().nullable(),
    escalationLevel: z.number().int(),
    approvers: z.array(
      z.object({
        userId: z.uuid(),
        name: z.string(),
        status: z.string(),
        via: z.string(),
        delegatedFrom: UserRef.nullable(),
        reason: ApproverReason,
        decidedAt: z.string().nullable(),
      }),
    ),
  })
  .meta({ id: 'ApprovalStepView' });

export const ApprovalHistoryEntry = z
  .object({
    id: z.uuid(),
    action: z.string(),
    stepIndex: z.number().int().nullable(),
    actor: UserRef.nullable(),
    onBehalfOf: UserRef.nullable(),
    comment: z.string().nullable(),
    details: z.record(z.string(), z.unknown()),
    createdAt: z.string(),
  })
  .meta({ id: 'ApprovalHistoryEntry' });

export const ApprovalRequestDetail = ApprovalInboxItem.extend({
  ruleVersion: z.number().int(),
  comment: z.string().nullable(),
  decidedAt: z.string().nullable(),
  /**
   * The record (§11.8): LIVE (as it is now) for the requester and the current pending approvers while the request is
   * pending; SNAPSHOT (as submitted) for everyone else allowed to open the request once it moved on or was decided;
   * HIDDEN (data = {}) for rule managers who are not participants (metadata only).
   */
  record: z.object({
    id: z.uuid(),
    entityKey: z.string(),
    title: z.string(),
    dataSource: z.enum(['LIVE', 'SNAPSHOT', 'HIDDEN']),
    data: z.record(z.string(), z.unknown()),
    stateKey: z.string().nullable(),
    version: z.number().int(),
    /** = form.key / form.version (the entity's schema at the record's version) */
    formKey: z.string(),
    formVersion: z.number().int(),
    /** §4.2d: a place of somebody the caller may not follow was left out (null); sent only when true */
    positionsHidden: z.literal(true).optional(),
  }),
  /** Schema to render `record.data`: the entity's form at the record's version */
  form: z.object({ key: z.string(), version: z.number().int(), schema: z.unknown() }),
  workflow: z.object({ key: z.string().nullable(), version: z.number().int().nullable() }),
  steps: z.array(ApprovalStepView),
  history: z.array(ApprovalHistoryEntry),
  /**
   * Simulator part 2 N4: the stops of a plan request (entityKey plan; null otherwise and for HIDDEN), as they are now
   * while pending, ordered by day and sequence (≤ 500; `planStopsTruncated` when more). Phase 11 (SEC10-4 L2): once
   * the request is decided, null for a reader other than the owner (a requester too) whose approval scope no longer
   * holds the owner.
   */
  planStops: z
    .array(
      z.object({
        itemId: z.uuid(),
        date: z.string().nullable(),
        sequence: z.number().int().nullable(),
        customerId: z.uuid().nullable(),
        customerName: z.string().nullable(),
        customerCode: z.string().nullable(),
        city: z.string().nullable(),
        /** Territory node the customer belongs to */
        areaName: z.string().nullable(),
        /** master visit_purpose */
        purposeCode: z.string().nullable(),
        timeFrom: z.string().nullable(),
        timeTo: z.string().nullable(),
      }),
    )
    .nullable()
    .meta({ id: 'ApprovalPlanStops' }),
  planStopsTruncated: z.boolean(),
  /** What the caller may do now */
  can: z.object({
    approve: z.boolean(),
    reject: z.boolean(),
    return: z.boolean(),
    delegate: z.boolean(),
    comment: z.boolean(),
    cancel: z.boolean(),
  }),
}).meta({ id: 'ApprovalRequestDetail' });

export const APPROVAL_ACTIONS = ['APPROVE', 'REJECT', 'RETURN', 'DELEGATE', 'COMMENT', 'CANCEL'] as const;
export const ApprovalActionRequest = z
  .object({
    action: z.enum(APPROVAL_ACTIONS),
    /** Client id: the same id again returns the first result */
    operationId: z.uuid(),
    /** Request version the decision was made on (inbox / detail `version`) */
    version: z.number().int().min(1),
    /** Required for REJECT, RETURN, DELEGATE, COMMENT */
    comment: z.string().trim().max(2000).optional(),
    /** DELEGATE: the person who decides instead of me (this request only) */
    delegateToUserId: z.uuid().optional(),
    /**
     * APPROVE of an expense claim (PHASE9 §8): approved amount per item (≤ the item amount; items not listed keep
     * their amount). Ignored for other objects.
     */
    itemAdjustments: z
      .array(
        z
          .object({ itemId: z.uuid(), approvedAmount: z.number().min(0), comment: z.string().max(1000).nullish() })
          .strict(),
      )
      .max(100)
      .optional(),
  })
  .strict()
  .meta({ id: 'ApprovalActionRequest' });

export const ApprovalActionResult = z
  .object({
    requestId: z.uuid(),
    action: z.enum(APPROVAL_ACTIONS),
    /** Request status after the action */
    status: z.enum(APPROVAL_STATUSES),
    /** The step moved on (APPROVE of an ALL step may wait for others) */
    stepIndex: z.number().int(),
    replayed: z.boolean(),
    version: z.number().int(),
  })
  .meta({ id: 'ApprovalActionResult' });

export const ApprovalBulkRequest = z
  .object({
    action: z.enum(['APPROVE', 'REJECT']),
    comment: z.string().trim().max(2000).optional(),
    items: z
      .array(z.object({ requestId: z.uuid(), version: z.number().int().min(1), operationId: z.uuid() }).strict())
      .min(1)
      .max(100),
  })
  .strict()
  .meta({ id: 'ApprovalBulkRequest' });

export const ApprovalBulkResult = z
  .object({
    results: z.array(
      z.object({
        requestId: z.uuid(),
        ok: z.boolean(),
        status: z.enum(APPROVAL_STATUSES).nullable(),
        error: z.object({ code: z.string(), reason: z.string().nullable(), message: z.string() }).nullable(),
      }),
    ),
  })
  .meta({ id: 'ApprovalBulkResult' });

// ───────────────────────────── delegations ─────────────────────────────

export const DelegationCreateRequest = z
  .object({
    toUserId: z.uuid(),
    /** Admins (approval.rule.manage) may delegate for someone else; default = me */
    fromUserId: z.uuid().optional(),
    startsOn: IsoDate,
    endsOn: IsoDate,
    /** Empty = every entity */
    entityKeys: z.array(EntityKey).max(50).default([]),
    reason: Reason,
  })
  .strict()
  .meta({ id: 'ApprovalDelegationCreateRequest' });

export const DelegationRevokeRequest = z
  .object({ reason: Reason })
  .strict()
  .meta({ id: 'ApprovalDelegationRevokeRequest' });

export const ApprovalDelegationView = z
  .object({
    id: z.uuid(),
    from: UserRef,
    to: UserRef,
    startsOn: z.string(),
    endsOn: z.string(),
    entityKeys: z.array(z.string()),
    reason: z.string(),
    /** ACTIVE (today inside the period) | SCHEDULED | EXPIRED | REVOKED */
    status: z.enum(['ACTIVE', 'SCHEDULED', 'EXPIRED', 'REVOKED']),
    createdAt: z.string(),
  })
  .meta({ id: 'ApprovalDelegation' });
export const ApprovalDelegationList = z.array(ApprovalDelegationView).meta({ id: 'ApprovalDelegationList' });
export const DelegationListQuery = z
  .object({
    /** mine (from or to me, default) | all (approval.rule.manage) */
    who: z.enum(['mine', 'all']).default('mine'),
  })
  .strict();

/** Approval settings of the organization (§11.8, tenant data): who the fallback / escalation approvers are. */
export const ApprovalSettings = z
  .object({
    /** Role keys whose holders (with approval.request.act and the record in scope) are the fallback approvers */
    fallbackRoleKeys: z.array(z.string().min(1).max(64)).min(1).max(10),
    version: z.number().int(),
    updatedAt: z.string().nullable(),
  })
  .meta({ id: 'ApprovalSettings' });
export const ApprovalSettingsUpdateRequest = z
  .object({
    fallbackRoleKeys: z.array(z.string().min(1).max(64)).min(1).max(10),
    /** Current settings version (optimistic lock) */
    version: z.number().int().min(1),
    reason: z.string().trim().min(1).max(500),
  })
  .strict()
  .meta({ id: 'ApprovalSettingsUpdateRequest' });
