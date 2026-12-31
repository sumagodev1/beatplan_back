import { z } from 'zod';
import { IsoDate, IsoDateTime, StoredIsoDateTime } from './common.js';
import { FileMeta } from './files.js';
import { PlanStateEntry } from './planning.js';

/** PHASE9_CONTRACT §7 — tasks (one row per assignee; workflow `task`). Shapes recorded in §11.7. */

const Labels = z.record(z.string(), z.string());
const bool = z
  .enum(['true', 'false'])
  .transform((v) => v === 'true')
  .optional();
const UserRef = z.object({ id: z.uuid(), name: z.string().nullable() }).nullable();

export const TaskCreateRequest = z
  .object({
    title: z.string().trim().min(1).max(200),
    description: z.string().max(4000).nullish(),
    categoryCode: z.string().min(1).max(64),
    priorityCode: z.string().max(64).nullish(),
    dueAt: IsoDateTime,
    assignees: z
      .object({ userIds: z.array(z.uuid()).max(500).optional(), teamId: z.uuid().optional() })
      .strict()
      .refine((a) => (a.userIds?.length ?? 0) > 0 || !!a.teamId, { message: 'Choose at least one person or a team' }),
    customerId: z.uuid().nullish(),
    visitId: z.uuid().nullish(),
    planItemId: z.uuid().nullish(),
    territoryNodeId: z.uuid().nullish(),
    attachmentFileIds: z.array(z.uuid()).max(10).optional(),
    customData: z.record(z.string(), z.unknown()).optional(),
  })
  .strict()
  .meta({ id: 'TaskCreateRequest' });

export const TasksQuery = z
  .object({
    status: z.string().max(64).optional(),
    category: z.string().max(64).optional(),
    assigneeUserId: z.uuid().optional(),
    mine: bool,
    createdByMe: bool,
    overdue: bool,
    customerId: z.uuid().optional(),
    batchId: z.uuid().optional(),
    dueFrom: IsoDate.optional(),
    dueTo: IsoDate.optional(),
    q: z.string().trim().max(100).optional(),
    page: z.coerce.number().int().min(1).default(1),
    pageSize: z.coerce.number().int().min(1).max(200).default(50),
  })
  .meta({ id: 'TasksQuery' });

/**
 * Phase 10 (PHASE10_CONTRACT §7.2): GET /mobile/tasks — TasksQuery + `scope`: mine (assigned to me) | team (tasks of
 * other people I see: assigned by me or in my data scope). Default: everything I see (as the web list).
 */
export const MobileTasksQuery = TasksQuery.extend({ scope: z.enum(['mine', 'team']).optional() }).meta({
  id: 'MobileTasksQuery',
});

export const TaskRow = z
  .object({
    id: z.uuid(),
    batchId: z.uuid(),
    title: z.string(),
    categoryCode: z.string(),
    priorityCode: z.string().nullable(),
    dueAt: z.string(),
    overdue: z.boolean(),
    status: z.string(),
    statusLabels: Labels,
    statusCategory: z.string().nullable(),
    assignee: UserRef,
    assignedBy: UserRef,
    customer: z.object({ id: z.uuid(), name: z.string() }).nullable(),
    visitId: z.uuid().nullable(),
    planItemId: z.uuid().nullable(),
    territoryNodeId: z.uuid().nullable(),
    attachmentCount: z.number().int(),
    commentCount: z.number().int(),
    version: z.number().int(),
    createdAt: z.string(),
    updatedAt: z.string(),
  })
  .meta({ id: 'TaskRow' });
export type TaskRow = z.infer<typeof TaskRow>;

export const TaskHistoryEntry = z
  .object({
    id: z.uuid(),
    /** CREATED | TRANSITION | COMMENT | REASSIGNED | UPDATED | PROGRESS | OVERDUE */
    kind: z.string(),
    action: z.string().nullable(),
    fromState: z.string().nullable(),
    toState: z.string().nullable(),
    comment: z.string().nullable(),
    evidence: z.record(z.string(), z.unknown()),
    actorUserId: z.uuid().nullable(),
    actorName: z.string().nullable(),
    source: z.string(),
    at: z.string(),
    /** §11.13: action `escalate` — who it went to and the escalation level (1 = first); null on other rows */
    escalatedTo: z.uuid().nullable(),
    escalatedToName: z.string().nullable(),
    level: z.number().int().nullable(),
    /** P11-K38: comments — the `clientId` it was sent with; null on other rows */
    clientId: z.uuid().nullable(),
  })
  .meta({ id: 'TaskHistoryEntry' });

/** §11.13: the latest escalation of a task (phone record), null when never escalated */
export const TaskEscalation = z
  .object({
    level: z.number().int().nullable(),
    escalatedTo: z.uuid().nullable(),
    escalatedToName: z.string().nullable(),
    at: z.string(),
  })
  .meta({ id: 'TaskEscalation' });

export const TaskEvidenceRule = z
  .object({ photo: z.boolean(), gps: z.boolean(), comment: z.boolean(), minPhotos: z.number().int() })
  .meta({ id: 'TaskEvidenceRule' });

export const TaskDetail = TaskRow.extend({
  description: z.string().nullable(),
  actions: z.array(
    z.object({
      action: z.string(),
      to: z.string(),
      labels: Labels,
      reasonRequired: z.boolean(),
      evidence: z.record(z.string(), z.unknown()).nullable(),
    }),
  ),
  history: z.array(TaskHistoryEntry),
  attachments: z.array(FileMeta),
  evidenceRule: TaskEvidenceRule,
  customData: z.record(z.string(), z.unknown()),
  /** §4.2d (P11-B179): a place somebody else filled in was left out (sent only when true) */
  positionsHidden: z.literal(true).optional(),
}).meta({ id: 'TaskDetail' });

export const TaskEvidence = z
  .object({
    fileIds: z.array(z.uuid()).max(10).optional(),
    lat: z.number().min(-90).max(90).nullish(),
    lng: z.number().min(-180).max(180).nullish(),
    accuracyM: z.number().min(0).max(100_000).nullish(),
  })
  .strict()
  .meta({ id: 'TaskEvidence' });

export const TaskTransitionRequest = z
  .object({
    action: z.string().min(1).max(64),
    version: z.number().int().min(1),
    comment: z.string().max(2000).nullish(),
    evidence: TaskEvidence.optional(),
  })
  .strict()
  .meta({ id: 'TaskTransitionRequest' });

export const TaskUpdateRequest = z
  .object({
    version: z.number().int().min(1),
    title: z.string().trim().min(1).max(200).optional(),
    description: z.string().max(4000).nullish(),
    // a stored due time outside the year range may be sent back unchanged; a changed one is checked by the service
    dueAt: StoredIsoDateTime.optional(),
    priorityCode: z.string().max(64).nullish(),
  })
  .strict()
  .meta({ id: 'TaskUpdateRequest' });

export const TaskReassignRequest = z
  .object({ version: z.number().int().min(1), userId: z.uuid(), reason: z.string().trim().min(1).max(1000) })
  .strict()
  .meta({ id: 'TaskReassignRequest' });

export const TaskCommentRequest = z
  .object({
    /** P11-C82: the person this belongs to. Only compared: anybody else signed in → 409 PERSON_MISMATCH */
    forUserId: z.uuid().optional(),
    body: z.string().trim().min(1).max(2000),
    /** P11-K38: the client's id of this comment; sent again after any time it is not posted twice */
    clientId: z.uuid().optional(),
  })
  .strict()
  .meta({ id: 'TaskCommentRequest' });

export const TaskCreateResult = z
  .object({ batchId: z.uuid(), tasks: z.array(TaskRow) })
  .meta({ id: 'TaskCreateResult' });

/** Phone record (pull dataset `tasks`, push serverRecord). */
export const TaskRecord = z
  .object({
    id: z.uuid(),
    batchId: z.uuid(),
    title: z.string(),
    description: z.string().nullable(),
    categoryCode: z.string(),
    priorityCode: z.string().nullable(),
    dueAt: z.string(),
    overdue: z.boolean(),
    status: z.string(),
    /** labels + category of the status in the published task workflow (offline display, like ExpenseClaimRecord) */
    statusLabels: Labels,
    statusCategory: z.string().nullable(),
    assignedByUserId: z.uuid().nullable(),
    assignedByName: z.string().nullable(),
    customerId: z.uuid().nullable(),
    visitId: z.uuid().nullable(),
    evidenceRule: TaskEvidenceRule,
    attachmentFileIds: z.array(z.uuid()),
    progressNote: z.string().nullable(),
    lastComment: z.string().nullable(),
    /** §11.13: latest escalation (history `escalate` row), null when never escalated */
    escalation: TaskEscalation.nullable(),
    customData: z.record(z.string(), z.unknown()),
    closedAt: z.string().nullable(),
    version: z.number().int(),
  })
  .meta({ id: 'TaskRecord' });

/** sync entity `task`: ACTION accept / start / submit; UPDATE { progressNote } */
export const TaskActionPayload = z.object({
  comment: z.string().max(2000).nullish(),
  evidenceFileIds: z.array(z.uuid()).max(10).optional(),
  lat: z.number().min(-90).max(90).nullish(),
  lng: z.number().min(-180).max(180).nullish(),
  accuracyM: z.number().min(0).max(100_000).nullish(),
});
export const TaskUpdatePayload = z.object({ progressNote: z.string().max(2000).nullish() });

/** States of a published workflow (task, expense_claim): same entries as PlanStateList */
export const WorkflowStateList = z.array(PlanStateEntry).meta({ id: 'WorkflowStateList' });
