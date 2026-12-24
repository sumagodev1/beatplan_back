import { z } from 'zod';
import {
  AttendanceActionPayload,
  AttendanceCreatePayload,
  AttendanceUpdatePayload,
  CustomerCreatePayload,
  CustomerUpdatePayload,
  VisitActionPayload,
  VisitCreatePayload,
  VisitUpdatePayload,
} from './records.js';
import { TaskActionPayload, TaskUpdatePayload } from './tasks.js';
import { EntityKey } from './entities.js';
import { TransitionEvidence } from './workflows.js';

/**
 * PHASE9_CONTRACT §11.11: the payloads of POST /mobile/sync/push operations as OpenAPI components, so the clients'
 * drift tests read docs/openapi.json only. The very schema instances the server parses are registered (no clones).
 * Entities that reuse a request schema: attendance_correction CREATE → AttendanceCorrectionCreate, leave_request
 * CREATE → LeaveRequestCreate, expense_claim CREATE / UPDATE → ExpenseClaimDraft; their ACTIONs (cancel, submit,
 * withdraw) carry SyncCommentPayload.
 */
export const SyncCommentPayload = z
  .object({ comment: z.string().max(2000).nullish() })
  .meta({ id: 'SyncCommentPayload' });

// ───────────────────────────── Phase 10 (PHASE10_CONTRACT §7.3) ─────────────────────────────

/** entity_record CREATE — the operation's entityId becomes the record id (the phone names its record). */
export const EntityRecordCreatePayload = z
  .object({
    entityKey: EntityKey,
    data: z.record(z.string(), z.unknown()),
    nodeId: z.uuid().nullish(),
    ownerUserId: z.uuid().nullish(),
  })
  .strict();
/** entity_record UPDATE — merged over the stored values (null clears a key); `baseVersion` = the version edited. */
export const EntityRecordUpdatePayload = z
  .object({
    data: z.record(z.string(), z.unknown()).optional(),
    nodeId: z.uuid().nullish(),
    ownerUserId: z.uuid().nullish(),
  })
  .strict();
/** entity_record ACTION `transition` — a workflow transition of the record; `baseVersion` = the version seen. */
export const EntityRecordTransitionPayload = z
  .object({
    transitionKey: z.string().min(1).max(64),
    comment: z.string().trim().max(2000).optional(),
    evidence: TransitionEvidence.optional(),
    formValues: z.record(z.string(), z.unknown()).optional(),
  })
  .strict();
/**
 * form_submission CREATE — a standalone custom form filled on the phone (entityId = submission id). A version that
 * is no longer the current one is accepted while the form is active (offline fill); a withdrawn form → REJECTED
 * STALE_VERSION (permanent).
 */
export const FormSubmissionCreatePayload = z
  .object({
    formKey: z.string().min(1).max(64),
    formVersion: z.number().int().min(1).optional(),
    values: z.record(z.string(), z.unknown()),
    /** customerId: a customer the submitter sees; recordId: the record of an entity-purpose form */
    context: z.object({ customerId: z.uuid().nullish(), recordId: z.uuid().nullish() }).strict().optional(),
  })
  .strict();

const registered: [z.ZodType, string][] = [
  [CustomerCreatePayload, 'CustomerCreatePayload'],
  [CustomerUpdatePayload, 'CustomerUpdatePayload'],
  [VisitCreatePayload, 'VisitCreatePayload'],
  [VisitUpdatePayload, 'VisitUpdatePayload'],
  [VisitActionPayload, 'VisitActionPayload'],
  [AttendanceCreatePayload, 'AttendanceCreatePayload'],
  [AttendanceUpdatePayload, 'AttendanceUpdatePayload'],
  [AttendanceActionPayload, 'AttendanceActionPayload'],
  [TaskActionPayload, 'TaskActionPayload'],
  [TaskUpdatePayload, 'TaskUpdatePayload'],
  [EntityRecordCreatePayload, 'EntityRecordCreatePayload'],
  [EntityRecordUpdatePayload, 'EntityRecordUpdatePayload'],
  [EntityRecordTransitionPayload, 'EntityRecordTransitionPayload'],
  [FormSubmissionCreatePayload, 'FormSubmissionCreatePayload'],
];
for (const [schema, id] of registered) if (!z.globalRegistry.has(schema)) z.globalRegistry.add(schema, { id });
