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
];
for (const [schema, id] of registered) if (!z.globalRegistry.has(schema)) z.globalRegistry.add(schema, { id });
