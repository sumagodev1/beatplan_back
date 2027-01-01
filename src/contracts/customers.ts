import { z } from 'zod';
import { SystemReason } from './system-reason.js';
import { LanguageLabels } from './common.js';

/**
 * PHASE7_CONTRACT §4 / §11.5 — customers: fields (mobile names, §11.0), contacts, assignments, history, verification
 * (customer_verification workflow states), duplicate detection, bulk reassignment, Customer 360, export.
 * Every code is a master value; every write carries `reason` (audited) except mobile pushes.
 */
const Reason = z.string().trim().min(1).max(500);
const MasterCode = z.string().trim().min(1).max(64);
const Text = (max: number) => z.string().trim().max(max);
const Lat = z.number().min(-90).max(90);
const Lng = z.number().min(-180).max(180);
const CustomerCode = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .regex(/^[A-Za-z0-9][A-Za-z0-9_./-]*$/, 'letters, digits, _ . / -');

export const MATCH_KINDS = ['phone', 'taxId', 'code', 'name'] as const;
/**
 * A suspected duplicate. Review fix H1 (§11.8): the match is organization-wide, but a candidate outside the caller's
 * customer scope is REDACTED — `outOfScope: true` with id / name / code / distanceM / score null; only `matchedOn` is
 * kept, so the UI can say "a similar customer exists that you can't see — ask your manager or create with a reason".
 */
export const DuplicateCandidateView = z
  .object({
    id: z.uuid().nullable(),
    name: z.string().nullable(),
    code: z.string().nullable(),
    /** Metres (rounded); null when either point is unknown, or the candidate is out of scope */
    distanceM: z.number().nullable(),
    /** 1 for exact matches, else the name similarity (0…1, 2 decimals); null when out of scope */
    score: z.number().nullable(),
    matchedOn: z.array(z.enum(MATCH_KINDS)),
    /** True = a customer outside the caller's scope matched (details withheld) */
    outOfScope: z.boolean(),
  })
  .meta({ id: 'DuplicateCandidate' });

export const CustomerContact = z
  .object({
    id: z.uuid(),
    name: z.string(),
    designation: z.string().nullable(),
    phone: z.string().nullable(),
    email: z.string().nullable(),
    isPrimary: z.boolean(),
  })
  .meta({ id: 'CustomerContact' });

export const CustomerContactInput = z
  .object({
    /** Existing contact id (kept); absent = new contact. Contacts not listed are removed. */
    id: z.uuid().optional(),
    name: z.string().trim().min(1).max(200),
    designation: Text(100).nullish(),
    phone: Text(20).nullish(),
    email: z
      .email()
      .max(254)
      .nullish()
      .or(z.literal('').transform(() => null)),
    isPrimary: z.boolean().optional(),
  })
  .strip();

/** "Create anyway" after a DUPLICATE_SUSPECTED answer: reason = master duplicate_override_reason code. */
export const DuplicateOverride = z
  .object({
    reason: MasterCode,
    remark: Text(500).nullish(),
    /** The candidates the user saw (informational) */
    candidateIds: z.array(z.uuid()).max(50).optional(),
  })
  .strip()
  .meta({ id: 'DuplicateOverride' });

export const CustomerRow = z
  .object({
    id: z.uuid(),
    code: z.string().nullable(),
    name: z.string(),
    /** master customer_type */
    type: z.string().nullable(),
    /** master customer_category */
    category: z.string().nullable(),
    /** master customer_class (A / B / C) */
    customerClass: z.string().nullable(),
    /** master priority */
    priority: z.string().nullable(),
    /** master visit_frequency; a value with metadata.custom uses visitEveryDays */
    visitFrequency: z.string().nullable(),
    visitEveryDays: z.number().int().nullable(),
    parentCustomerId: z.uuid().nullable(),
    territoryNodeId: z.uuid().nullable(),
    territoryName: z.string().nullable(),
    assignedUserId: z.uuid().nullable(),
    assignedUserName: z.string().nullable(),
    /** master customer_status (metadata.active says whether it counts as active) */
    status: z.string(),
    statusLabels: LanguageLabels.nullable(),
    /** §11.8: the status counts as active (customer_status metadata.active, derived by the server) */
    active: z.boolean(),
    /** customer_verification workflow state code; null = verification not required */
    verificationStatus: z.string().nullable(),
    verificationLabels: LanguageLabels.nullable(),
    /** OPEN | IN_PROGRESS | DONE | CANCELLED (workflow state category) */
    verificationCategory: z.string().nullable(),
    phone: z.string().nullable(),
    email: z.string().nullable(),
    taxId: z.string().nullable(),
    /** Address line 1 */
    address: z.string().nullable(),
    addressLine2: z.string().nullable(),
    city: z.string().nullable(),
    district: z.string().nullable(),
    state: z.string().nullable(),
    pinCode: z.string().nullable(),
    /** Alias of pinCode (mobile reader) */
    pincode: z.string().nullable(),
    lat: z.number().nullable(),
    lng: z.number().nullable(),
    locationAccuracyM: z.number().nullable(),
    locationCapturedAt: z.string().nullable(),
    /** WEB | MOBILE | IMPORT | SYSTEM */
    source: z.string().nullable(),
    version: z.number().int(),
    createdAt: z.string(),
    updatedAt: z.string(),
  })
  .meta({ id: 'CustomerRow' });
export type CustomerRow = z.infer<typeof CustomerRow>;
export const CustomerList = z.array(CustomerRow).meta({ id: 'CustomerList' });

export const CustomerDetail = CustomerRow.extend({
  parentName: z.string().nullable(),
  contacts: z.array(CustomerContact),
  customData: z.record(z.string(), z.unknown()),
  /** Beats the customer belongs to (module 6) */
  beats: z.array(z.object({ id: z.uuid(), code: z.string(), name: z.string(), sequence: z.number().int() })),
  /** Open duplicate reviews of this customer */
  openDuplicates: z.number().int(),
}).meta({ id: 'CustomerDetail' });
export type CustomerDetail = z.infer<typeof CustomerDetail>;

const Bool = z.enum(['true', 'false']);
export const CustomersQuery = z.object({
  search: z.string().trim().max(100).optional(),
  /** Alias of search */
  q: z.string().trim().max(100).optional(),
  status: z.string().max(64).optional(),
  /** true = only statuses whose customer_status master value has metadata.active = true (Phase 8 builder); false = the others */
  active: Bool.optional(),
  /** Workflow state code, or NONE (verification not required) */
  verificationStatus: z.string().max(64).optional(),
  /** Phase 9 (§9): every verification state of this workflow category (several waiting states at once) */
  verificationCategory: z.enum(['OPEN', 'IN_PROGRESS', 'DONE', 'CANCELLED']).optional(),
  type: z.string().max(64).optional(),
  category: z.string().max(64).optional(),
  customerClass: z.string().max(64).optional(),
  priority: z.string().max(64).optional(),
  /** Customers of this TERRITORY node's subtree */
  territoryNodeId: z.uuid().optional(),
  assignedUserId: z.uuid().optional(),
  unassigned: Bool.optional(),
  /** Customers of this beat (module 6) */
  beatId: z.uuid().optional(),
  sort: z.enum(['name', 'code', 'updatedAt']).default('name'),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(200).default(20),
});

const CustomerFieldsShape = {
  /** Empty = generated from the organization's customer code pattern (org settings customerCode) */
  code: CustomerCode.nullish(),
  name: z.string().trim().min(1).max(200),
  type: MasterCode.nullish(),
  category: MasterCode.nullish(),
  customerClass: MasterCode.nullish(),
  priority: MasterCode.nullish(),
  visitFrequency: MasterCode.nullish(),
  visitEveryDays: z.number().int().min(1).max(365).nullish(),
  parentCustomerId: z.uuid().nullish(),
  territoryNodeId: z.uuid().nullish(),
  assignedUserId: z.uuid().nullish(),
  phone: Text(20).nullish(),
  email: z
    .email()
    .max(254)
    .nullish()
    .or(z.literal('').transform(() => null)),
  taxId: Text(30).nullish(),
  address: Text(500).nullish(),
  addressLine2: Text(200).nullish(),
  city: Text(100).nullish(),
  district: Text(100).nullish(),
  state: Text(100).nullish(),
  pinCode: Text(12).nullish(),
  /** Alias of pinCode */
  pincode: Text(12).nullish(),
  lat: Lat.nullish(),
  lng: Lng.nullish(),
  locationAccuracyM: z.number().min(0).max(100_000).nullish(),
  locationCapturedAt: z.iso.datetime({ offset: true }).nullish(),
  contacts: z.array(CustomerContactInput).max(20).optional(),
  /** Organization custom fields (custom-field schema target `customer`); merged per key, null clears a key */
  customData: z.record(z.string(), z.unknown()).optional(),
  duplicateOverride: DuplicateOverride.nullish(),
};

export const CustomerCreateRequest = z
  .object({
    ...CustomerFieldsShape,
    reason: Reason.optional(),
    /** P11-K43: the client's id of this customer; sent again after any time it is not created twice */
    operationId: z.string().max(100).optional(),
  })
  .strict()
  .meta({ id: 'CustomerCreateRequest' });
export const CustomerUpdateRequest = z
  .object({
    ...CustomerFieldsShape,
    name: CustomerFieldsShape.name.optional(),
    version: z.number().int().min(1),
    reason: Reason,
  })
  .strict()
  .meta({ id: 'CustomerUpdateRequest' });

export const CustomerStatusRequest = z
  .object({
    version: z.number().int().min(1),
    reason: Reason,
    /** Target customer_status code; default: the first inactive (deactivate) / active (activate) value of the list */
    status: MasterCode.optional(),
  })
  .strict()
  .meta({ id: 'CustomerStatusRequest' });

export const CustomerImpact = z
  .object({
    /** Planned visits from today on that are not finished */
    futureVisits: z.number().int(),
    /**
     * Of those, the open (not started) visits that deactivating closes through the visit workflow's `cancel` action
     * (P7-S2); in-progress visits and visits the workflow cannot cancel stay with the person
     */
    cancellableVisits: z.number().int(),
    /**
     * Open planned visits from today on that deactivating would KEEP open (security SEC2-M2): the workflow has no
     * cancel transition from their state, the caller lacks the transition's permission, its guard fails, or the
     * visit's owner is outside the caller's scope
     */
    keptVisits: z.number().int(),
    /** Plan items (Phase 8; 0 until then) */
    planItems: z.number().int(),
    /** Beats that list the customer(s) */
    beats: z.number().int(),
    customers: z.number().int(),
    affected: z.array(z.object({ kind: z.string(), id: z.string(), label: z.string() })),
  })
  .meta({ id: 'CustomerImpact' });

/** Deactivate / activate result (P7-S2): the customer + what the change did to other work. */
export const CustomerStatusResult = CustomerDetail.extend({
  effects: z.object({
    /** Open planned visits closed through the visit workflow's cancel action (system reason) */
    visitsCancelled: z.number().int(),
    /** Open planned visits left as they were (the workflow has no cancel action from their state / changed meanwhile) */
    visitsKept: z.number().int(),
    /** Beats listing the customer whose phone record changed (inactive customers are left out of beat records) */
    beatsUpdated: z.number().int(),
  }),
}).meta({ id: 'CustomerStatusResult' });

/** Customer 360 note (P7-S5): append-only free text with author and time. */
export const CustomerNote = z
  .object({
    id: z.uuid(),
    customerId: z.uuid(),
    text: z.string(),
    author: z.object({ id: z.uuid(), name: z.string() }),
    createdAt: z.string(),
  })
  .meta({ id: 'CustomerNote' });
export const CustomerNotes = z.array(CustomerNote).meta({ id: 'CustomerNotes' });
export const CustomerNoteCreateRequest = z
  .object({ text: z.string().trim().min(1).max(2000) })
  .strict()
  .meta({ id: 'CustomerNoteCreateRequest' });

export const CustomerVerifyRequest = z
  .object({
    decision: z.enum(['APPROVE', 'REJECT']),
    /** master verification_reason (required to reject when the workflow transition requires a reason) */
    reasonCode: MasterCode.nullish(),
    comment: Text(1000).nullish(),
    version: z.number().int().min(1).optional(),
  })
  .strict()
  .meta({ id: 'CustomerVerifyRequest' });

export const CustomerReassignRequest = z
  .object({
    customerIds: z.array(z.uuid()).min(1).max(5000),
    /** New assigned employee (null = unassign); absent = unchanged */
    assignedUserId: z.uuid().nullish(),
    /** New TERRITORY node (null = none); absent = unchanged */
    territoryNodeId: z.uuid().nullish(),
    reason: Reason.optional(),
  })
  .strict()
  .meta({ id: 'CustomerReassignRequest' });
export const CustomerReassignPreview = CustomerImpact.extend({
  /** Customers that would change */
  changing: z.number().int(),
  /** Already as requested */
  unchanged: z.number().int(),
}).meta({ id: 'CustomerReassignPreview' });
export const CustomerReassignResult = z
  .object({ updated: z.number().int(), skipped: z.number().int() })
  .meta({ id: 'CustomerReassignResult' });

export const CustomerHistoryEntry = z
  .object({
    id: z.uuid(),
    at: z.string(),
    version: z.number().int(),
    /** CREATED | UPDATED | DEACTIVATED | ACTIVATED | VERIFIED | REJECTED | REASSIGNED | DELETED */
    action: z.string(),
    changes: z.array(z.object({ field: z.string(), from: z.unknown(), to: z.unknown() })),
    reason: z.string().nullable(),
    systemReason: SystemReason,
    source: z.string(),
    actorUserId: z.uuid().nullable(),
    actorName: z.string().nullable(),
  })
  .meta({ id: 'CustomerHistoryEntry' });
export const CustomerHistory = z.array(CustomerHistoryEntry).meta({ id: 'CustomerHistory' });

export const CustomerAssignmentEntry = z
  .object({
    id: z.uuid(),
    userId: z.uuid().nullable(),
    userName: z.string().nullable(),
    territoryNodeId: z.uuid().nullable(),
    territoryName: z.string().nullable(),
    validFrom: z.string(),
    validTo: z.string().nullable(),
    reason: z.string().nullable(),
    systemReason: SystemReason,
  })
  .meta({ id: 'CustomerAssignmentEntry' });

const VisitLite = z.object({
  id: z.uuid(),
  date: z.string(),
  status: z.string(),
  employeeId: z.uuid(),
  employeeName: z.string().nullable(),
  outcome: z.string().nullable(),
});
export const Customer360 = z
  .object({
    customer: CustomerDetail,
    visits: z.object({ recent: z.array(VisitLite), upcoming: z.array(VisitLite), total: z.number().int() }),
    /** Entity records linked to the customer (entity relations) */
    records: z.array(
      z.object({ entityKey: z.string(), id: z.uuid(), title: z.string(), state: z.string().nullable() }),
    ),
    assignments: z.array(CustomerAssignmentEntry),
    /** Latest notes (20, newest first; all via GET /admin/customers/:id/notes) — P7-S5 */
    notes: z.array(CustomerNote),
    /** customer history + visits + notes, newest first (50) */
    timeline: z.array(
      z.object({
        id: z.string(),
        at: z.string(),
        kind: z.enum(['HISTORY', 'VISIT', 'NOTE']),
        title: z.string(),
        actorName: z.string().nullable(),
        detail: z.string().nullable(),
        systemReason: SystemReason,
      }),
    ),
    /**
     * The customer's tasks the caller may see (task.record.view scope, or assigned to / created by the caller), newest
     * due first (20). Empty without a task permission (PHASE9_CONTRACT §7).
     */
    tasks: z.array(
      z.object({
        id: z.uuid(),
        title: z.string(),
        status: z.string(),
        categoryCode: z.string(),
        dueAt: z.string(),
        overdue: z.boolean(),
        assigneeId: z.uuid(),
        assigneeName: z.string().nullable(),
      }),
    ),
    /** Orders / collections arrive with their module (Phase 13) */
    modules: z.object({ orders: z.boolean(), collections: z.boolean() }),
  })
  .meta({ id: 'Customer360' });

export const DuplicateReview = z
  .object({
    id: z.uuid(),
    customerId: z.uuid(),
    customerName: z.string(),
    customerCode: z.string().nullable(),
    /** Review fix L5 (§11.8): null (with candidateOutOfScope) when the candidate is outside the reviewer's scope */
    candidateId: z.uuid().nullable(),
    candidateName: z.string().nullable(),
    candidateCode: z.string().nullable(),
    candidateOutOfScope: z.boolean(),
    matchedOn: z.array(z.string()),
    score: z.number().nullable(),
    distanceM: z.number().nullable(),
    overrideReasonCode: z.string().nullable(),
    remark: z.string().nullable(),
    source: z.string(),
    /** OPEN | NOT_DUPLICATE | RESOLVED */
    status: z.string(),
    resolution: z.string().nullable(),
    deactivatedId: z.uuid().nullable(),
    resolutionReason: z.string().nullable(),
    createdAt: z.string(),
    createdByName: z.string().nullable(),
    resolvedAt: z.string().nullable(),
  })
  .meta({ id: 'DuplicateReview' });
export const DuplicateReviewList = z.array(DuplicateReview).meta({ id: 'DuplicateReviewList' });
export const DuplicatesQuery = z.object({
  status: z.enum(['OPEN', 'NOT_DUPLICATE', 'RESOLVED', 'ALL']).default('OPEN'),
  customerId: z.uuid().optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
});
export const DuplicateResolveRequest = z
  .object({
    /** NOT_DUPLICATE: keep both. DEACTIVATE: deactivate one of the two (deactivateCustomerId, default the new one). */
    resolution: z.enum(['NOT_DUPLICATE', 'DEACTIVATE']),
    deactivateCustomerId: z.uuid().nullish(),
    reason: Reason,
  })
  .strict()
  .meta({ id: 'DuplicateResolveRequest' });

export const DuplicateCheckRequest = z
  .object({
    id: z.uuid().optional(),
    name: z.string().trim().min(1).max(200),
    phone: Text(20).nullish(),
    taxId: Text(30).nullish(),
    code: Text(64).nullish(),
    lat: Lat.nullish(),
    lng: Lng.nullish(),
  })
  .strict()
  .meta({ id: 'DuplicateCheckRequest' });
export const DuplicateCheckResult = z
  .object({
    candidates: z.array(DuplicateCandidateView),
    /** Number of candidates redacted because they are outside the caller's scope */
    hiddenMatches: z.number().int(),
    rules: z.object({ radiusM: z.number(), nameThreshold: z.number(), fuzzyName: z.boolean() }),
  })
  .meta({ id: 'DuplicateCheckResult' });

export const CustomerExportQuery = CustomersQuery.omit({ page: true, pageSize: true }).extend({
  format: z.enum(['csv', 'xlsx']).default('csv'),
});

/** §11.8: GET /admin/customers/verification-states — the published customer_verification workflow's states */
export const CustomerVerificationStates = z
  .array(
    z.object({
      code: z.string(),
      labels: LanguageLabels,
      category: z.string(),
      sort: z.number().int(),
    }),
  )
  .meta({ id: 'CustomerVerificationStates' });

// ───────────────────────────── Phase 10: customer timeline on the phone (PHASE10_CONTRACT §7.2) ─────────────────────────────

export const CUSTOMER_TIMELINE_KINDS = ['VISIT', 'TASK', 'NOTE', 'ISSUE', 'VERIFICATION'] as const;
export const CustomerTimelineQuery = z
  .object({
    cursor: z.string().max(300).optional(),
    limit: z.coerce.number().int().min(1).max(100).default(30),
  })
  .meta({ id: 'CustomerTimelineQuery' });
export const CustomerTimelineItem = z
  .object({
    kind: z.enum(CUSTOMER_TIMELINE_KINDS),
    /** ISO instant (a planned visit without check-in: its planned day, 00:00 UTC — see `dateOnly`) */
    at: z.string(),
    /**
     * Simulator part 2: true when only a day is known (a planned visit not started yet): show `date`, never a time
     * from `at`
     */
    dateOnly: z.boolean(),
    /** ISO day when `dateOnly`, else null */
    date: z.string().nullable(),
    /** visit: purpose code (or status); task / issue: title; note: text (≤ 200); verification: VERIFIED | REJECTED */
    title: z.string(),
    /** visit / task / issue status code; note: null; verification: the history action */
    statusCode: z.string().nullable(),
    actorName: z.string().nullable(),
    /** visit / task / issue / note id; verification: the customer history row id */
    refId: z.uuid(),
  })
  .meta({ id: 'CustomerTimelineItem' });
export const CustomerTimelinePage = z
  .object({ items: z.array(CustomerTimelineItem), nextCursor: z.string().nullable() })
  .meta({ id: 'CustomerTimelinePage' });

/** Phase 10 (PHASE10_CONTRACT §11.9.2): READY images of a customer, newest first (≤ 50), with 5-minute download links. */
export const CustomerPhotoList = z
  .object({
    items: z.array(
      z.object({
        fileId: z.uuid(),
        purpose: z.string(),
        contentType: z.string(),
        sizeBytes: z.number().int().nullable(),
        createdAt: z.string(),
        /**
         * §4.2d (B6d): null when the photo holds the place of another person that the server can't remove for this
         * caller (`reason: POSITION_NOT_REMOVABLE`); released apps skip such an entry
         */
        downloadUrl: z.string().nullable(),
        expiresAt: z.string().nullable(),
        reason: z.literal('POSITION_NOT_REMOVABLE').optional(),
        /** The delivered copy has no position, so it differs from the stored original (only when true) */
        positionRemoved: z.literal(true).optional(),
      }),
    ),
  })
  .meta({ id: 'CustomerPhotoList' });
