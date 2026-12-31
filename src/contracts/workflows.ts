import { z } from 'zod';
import { WorkflowDefinition } from './bootstrap.js';
import { LanguageLabels } from './common.js';
import { EntityRecord } from './entities.js';

/** PHASE6_CONTRACT §4 / §11.5 — workflow studio and runtime transitions. */
const Reason = z.string().trim().min(1).max(500);
export const WorkflowKey = z.string().regex(/^[a-z][a-z0-9_]{1,63}$/, 'lower_snake_case, 2–64 characters');

export const WorkflowCreateRequest = z
  .object({ key: WorkflowKey, labels: LanguageLabels, definition: WorkflowDefinition, reason: Reason })
  .strict()
  .meta({ id: 'WorkflowCreateRequest' });

export const WorkflowUpdateRequest = z
  .object({
    labels: LanguageLabels.optional(),
    definition: WorkflowDefinition.optional(),
    /** Draft version (0 = no draft yet: the published version is being edited) */
    version: z.number().int().min(0),
    reason: Reason,
  })
  .strict()
  .meta({ id: 'WorkflowUpdateRequest' });

export const WorkflowPublishRequest = z
  .object({ version: z.number().int().min(1), reason: Reason, dryRun: z.boolean().default(false) })
  .strict()
  .meta({ id: 'WorkflowPublishRequest' });

export const WorkflowSummary = z
  .object({
    key: z.string(),
    labels: LanguageLabels,
    publishedVersion: z.number().int().nullable(),
    hasDraftChanges: z.boolean(),
    /** Draft version for PATCH / publish (0 = no draft) */
    version: z.number().int(),
    stateCount: z.number().int(),
    /** Entities whose definition uses this workflow */
    usedBy: z.array(z.string()),
    updatedAt: z.string(),
  })
  .meta({ id: 'WorkflowSummary' });
export const WorkflowSummaryList = z.array(WorkflowSummary).meta({ id: 'WorkflowSummaryList' });

export const WorkflowDetail = WorkflowSummary.extend({
  draft: WorkflowDefinition.nullable(),
  published: WorkflowDefinition.nullable(),
  versions: z.array(
    z.object({
      version: z.number().int(),
      publishedAt: z.string(),
      publishedBy: z.uuid().nullable(),
      reason: z.string().nullable(),
    }),
  ),
}).meta({ id: 'WorkflowDetail' });

export const WorkflowPublishResult = z
  .object({
    dryRun: z.boolean(),
    fromVersion: z.number().int().nullable(),
    toVersion: z.number().int(),
    diff: z.object({
      statesAdded: z.array(z.string()),
      statesRemoved: z.array(z.string()),
      transitionsAdded: z.array(z.string()),
      transitionsRemoved: z.array(z.string()),
    }),
    /** Records per state on older versions (they stay on their version) */
    impact: z.object({
      records: z.number().int(),
      byVersionState: z.array(
        z.object({ version: z.number().int(), state: z.string().nullable(), records: z.number().int() }),
      ),
    }),
    workflow: WorkflowSummary.optional(),
  })
  .meta({ id: 'WorkflowPublishResult' });

// ───────────────────────────── runtime ─────────────────────────────

/**
 * Transition evidence (§11.8): photos and signature are uploaded file ids (UUID, upload service — ownership / EXIF
 * checks Phase 9); gps is a fix with its accuracy and capture time.
 */
export const TransitionEvidence = z
  .object({
    photos: z.array(z.uuid()).min(1).max(10).optional(),
    gps: z
      .object({
        lat: z.number().min(-90).max(90),
        lng: z.number().min(-180).max(180),
        /** metres */
        accuracy: z.number().min(0).max(100000),
        /** ISO date-time of the fix */
        capturedAt: z.iso.datetime({ offset: true }),
      })
      .strict()
      .optional(),
    signature: z.uuid().optional(),
  })
  .strict()
  .meta({ id: 'TransitionEvidence' });

export const TransitionRequest = z
  .object({
    /** Transition action from the record's current state */
    transition: z.string().min(1).max(64),
    operationId: z.uuid(),
    /** Record version (optimistic lock) */
    version: z.number().int().min(1),
    comment: z.string().trim().max(2000).optional(),
    evidence: TransitionEvidence.optional(),
    /** Values of the evidence form (transition evidence.form) */
    formValues: z.record(z.string(), z.unknown()).optional(),
  })
  .strict()
  .meta({ id: 'TransitionRequest' });

export const AvailableTransition = z
  .object({
    action: z.string(),
    to: z.string(),
    labels: LanguageLabels,
    evidence: z.record(z.string(), z.unknown()),
    reasonRequired: z.boolean(),
    /** An approval rule applies (the record waits for approval instead of moving) */
    needsApproval: z.boolean(),
  })
  .meta({ id: 'AvailableTransition' });

export const TransitionLogEntry = z
  .object({
    id: z.uuid(),
    action: z.string(),
    fromState: z.string().nullable(),
    toState: z.string().nullable(),
    outcome: z.enum(['APPLIED', 'PENDING_APPROVAL', 'APPROVED', 'REJECTED', 'RETURNED', 'CANCELLED']),
    actorUserId: z.uuid().nullable(),
    actorName: z.string().nullable(),
    comment: z.string().nullable(),
    evidence: z.record(z.string(), z.unknown()),
    submissionId: z.uuid().nullable(),
    approvalRequestId: z.uuid().nullable(),
    workflowVersion: z.number().int(),
    createdAt: z.string(),
  })
  .meta({ id: 'TransitionLogEntry' });

export const RecordWorkflowView = z
  .object({
    workflowKey: z.string().nullable(),
    workflowVersion: z.number().int().nullable(),
    state: z
      .object({ code: z.string(), labels: LanguageLabels, category: z.string(), color: z.string().nullable() })
      .nullable(),
    pendingApprovalRequestId: z.uuid().nullable(),
    available: z.array(AvailableTransition),
    history: z.array(TransitionLogEntry),
    /**
     * §4.2d (P11-B192): a place in the evidence of a step of somebody I may not follow with `gps.timeline.view` is left
     * out (`evidence.gps: null`); clients show "hidden" instead of "not given"
     */
    positionsHidden: z.literal(true).optional(),
  })
  .meta({ id: 'RecordWorkflowView' });

export const TransitionResult = z
  .object({
    outcome: z.enum(['APPLIED', 'PENDING_APPROVAL']),
    /** Replay of an earlier operationId */
    replayed: z.boolean(),
    log: TransitionLogEntry,
    /** The record after the transition (unchanged while PENDING_APPROVAL) */
    record: EntityRecord,
  })
  .meta({ id: 'TransitionResult' });
