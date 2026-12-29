import { z } from 'zod';
import { IsoDate } from './common.js';

/** PHASE9_CONTRACT §4 (leave, balances, accrual, absence triggers). Shapes recorded in §11.4. */

const Labels = z.record(z.string(), z.string());
export const LEAVE_HALVES = ['FIRST', 'SECOND'] as const;

export const LeaveRequestCreate = z
  .object({
    /** client id (offline sync CREATE uses the operation's entityId); optional online */
    id: z.uuid().optional(),
    typeCode: z.string().min(1).max(64),
    fromDate: IsoDate,
    toDate: IsoDate,
    /** the leave starts in this half of fromDate (SECOND = afternoon only) */
    fromHalf: z.enum(LEAVE_HALVES).nullish(),
    /** the leave ends in this half of toDate (FIRST = morning only) */
    toHalf: z.enum(LEAVE_HALVES).nullish(),
    reason: z.string().trim().min(1).max(2000),
    documentFileId: z.uuid().nullish(),
  })
  .meta({ id: 'LeaveRequestCreate' });

/**
 * P11-L1: a leave year that has not begun has no days yet. Until the year end and the monthly accrual are posted, the
 * balance check counts what they will post. `available` = posted + accrual + carryForward.
 */
export const LeaveBalancePart = z
  .object({
    /** Leave year (the calendar year in which it starts) */
    year: z.number().int(),
    /** Days of the request in this year */
    requested: z.number(),
    /** On the balance already, pending requests taken off (may be below zero) */
    posted: z.number(),
    /** Monthly accrual still to be posted, up to the month of the first day of the leave in this year */
    accrual: z.number(),
    /** Carry-forward still to be posted: what is left of the year before, up to the maximum of the leave type */
    carryForward: z.number(),
    available: z.number(),
  })
  .meta({ id: 'LeaveBalancePart' });
export type LeaveBalancePart = z.infer<typeof LeaveBalancePart>;

export const LeaveRequestRow = z
  .object({
    id: z.uuid(),
    userId: z.uuid(),
    userName: z.string().nullable(),
    typeCode: z.string(),
    typeLabels: Labels,
    fromDate: IsoDate,
    toDate: IsoDate,
    fromHalf: z.enum(LEAVE_HALVES).nullable(),
    toHalf: z.enum(LEAVE_HALVES).nullable(),
    /** working days (employee calendar; weekly offs and holidays excluded; halves = 0.5) */
    days: z.number(),
    status: z.string(),
    statusLabels: Labels,
    reason: z.string(),
    documentFileId: z.uuid().nullable(),
    approvalRequestId: z.uuid().nullable(),
    decidedBy: z.uuid().nullable(),
    decidedByName: z.string().nullable(),
    decidedAt: z.string().nullable(),
    decisionComment: z.string().nullable(),
    /** available = now; afterApproval = available once this request is approved (pending already held) */
    balance: z
      .object({
        available: z.number(),
        afterApproval: z.number(),
        expected: z.boolean().optional(),
        /** As in `LeavePreview`. `available`, `afterApproval` and `expected` are about the first leave year only */
        parts: z.array(LeaveBalancePart).optional(),
      })
      .nullable(),
    impact: z.object({ plannedVisits: z.number().int(), replanningEventId: z.uuid().nullable() }),
    version: z.number().int(),
    createdAt: z.string(),
    /**
     * Review UI M15 (§11.12): decisions the CALLER can make on this row — `DIRECT` = POST /admin/leave/requests/:id/decision
     * (no approval request; in my leave.request.approve scope, not my own), `INBOX` = through the approvals inbox
     * (`approvalRequestId`; I am a pending approver of its current step). Empty in phone / sync records.
     */
    actions: z.array(
      z.object({
        action: z.enum(['APPROVE', 'REJECT']),
        via: z.enum(['DIRECT', 'INBOX']),
        reasonRequired: z.boolean(),
      }),
    ),
  })
  .meta({ id: 'LeaveRequestRow' });
export type LeaveRequestRow = z.infer<typeof LeaveRequestRow>;

export const LeaveDecisionRequest = z
  .object({
    decision: z.enum(['APPROVE', 'REJECT']),
    version: z.number().int().min(1),
    comment: z.string().max(2000).nullish(),
  })
  .meta({ id: 'LeaveDecisionRequest' });
export const LeaveCancelRequest = z
  .object({ version: z.number().int().min(1), comment: z.string().max(2000).nullish() })
  .meta({ id: 'LeaveCancelRequest' });

export const LeaveRequestsQuery = z.object({
  status: z.string().max(32).optional(),
  userId: z.uuid().optional(),
  typeCode: z.string().max(64).optional(),
  from: IsoDate.optional(),
  to: IsoDate.optional(),
  /** only my own requests */
  mine: z
    .enum(['true', 'false'])
    .optional()
    .transform((v) => v === 'true'),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(200).default(50),
});

export const LeaveBalanceRow = z
  .object({
    userId: z.uuid(),
    userName: z.string().nullable(),
    typeCode: z.string(),
    typeLabels: Labels,
    year: z.number().int(),
    /** Month (1–12) in which the leave year begins: 4 and year 2026 = April 2026 to March 2027 */
    yearStartMonth: z.number().int().optional(),
    opening: z.number(),
    accrued: z.number(),
    used: z.number(),
    pending: z.number(),
    adjusted: z.number(),
    available: z.number(),
    version: z.number().int(),
  })
  .meta({ id: 'LeaveBalanceRow' });
export type LeaveBalanceRow = z.infer<typeof LeaveBalanceRow>;

export const LeaveBalancesQuery = z.object({
  userId: z.uuid().optional(),
  year: z.coerce.number().int().min(2000).max(2100).optional(),
  typeCode: z.string().max(64).optional(),
  nodeId: z.uuid().optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(500).default(100),
});

export const LeaveBalanceAdjustRequest = z
  .object({
    userId: z.uuid(),
    typeCode: z.string().min(1).max(64),
    year: z.number().int().min(2000).max(2100),
    /** + adds days, − removes days (≠ 0) */
    delta: z
      .number()
      .min(-365)
      .max(365)
      .refine((n) => n !== 0 && Number.isInteger(n * 2), 'Use whole or half days'),
    reason: z.string().trim().min(1).max(500),
    /** optional optimistic check of the balance row */
    version: z.number().int().min(1).optional(),
  })
  .meta({ id: 'LeaveBalanceAdjustRequest' });

export const LEAVE_LEDGER_KINDS = [
  'ACCRUAL',
  'USE',
  'RESTORE',
  'ADJUST',
  'CARRY_FORWARD',
  'LAPSE',
  'PENDING_HOLD',
  'PENDING_RELEASE',
] as const;
export const LeaveLedgerQuery = z.object({
  userId: z.uuid(),
  typeCode: z.string().max(64).optional(),
  year: z.coerce.number().int().min(2000).max(2100).optional(),
});
export const LeaveLedgerEntry = z
  .object({
    id: z.uuid(),
    userId: z.uuid(),
    typeCode: z.string(),
    year: z.number().int(),
    kind: z.enum(LEAVE_LEDGER_KINDS),
    amount: z.number(),
    periodKey: z.string().nullable(),
    reason: z.string().nullable(),
    requestId: z.uuid().nullable(),
    actorUserId: z.uuid().nullable(),
    actorName: z.string().nullable(),
    createdAt: z.string(),
  })
  .meta({ id: 'LeaveLedgerEntry' });

export const LeaveCalendarQuery = z.object({
  from: IsoDate,
  to: IsoDate,
  nodeId: z.uuid().optional(),
  teamId: z.uuid().optional(),
  /** also show requests waiting for a decision (default true) */
  includePending: z
    .enum(['true', 'false'])
    .optional()
    .transform((v) => v !== 'false'),
});
export const LeaveCalendarRow = z
  .object({
    userId: z.uuid(),
    userName: z.string(),
    days: z.array(
      z.object({
        date: IsoDate,
        typeCode: z.string(),
        /** null = full day */
        half: z.enum(LEAVE_HALVES).nullable(),
        amount: z.number(),
        status: z.string(),
        requestId: z.uuid(),
      }),
    ),
  })
  .meta({ id: 'LeaveCalendarRow' });

export const MobileLeave = z
  .object({
    year: z.number().int(),
    balances: z.array(LeaveBalanceRow),
    /** my requests of the last 12 months + every pending one */
    requests: z.array(LeaveRequestRow),
    types: z.array(
      z.object({
        code: z.string(),
        labels: Labels,
        halfDayAllowed: z.boolean(),
        documentAfterDays: z.number().nullable(),
        allowNegative: z.boolean(),
        paid: z.boolean(),
      }),
    ),
    policy: z.object({ allowNegative: z.boolean(), backdateDays: z.number().int(), yearStartMonth: z.number().int() }),
  })
  .meta({ id: 'MobileLeave' });

export const LeavePreviewQuery = z.object({
  typeCode: z.string().min(1).max(64),
  fromDate: IsoDate,
  toDate: IsoDate,
  fromHalf: z.enum(LEAVE_HALVES).optional(),
  toHalf: z.enum(LEAVE_HALVES).optional(),
});
export const LeavePreview = z
  .object({
    days: z.number(),
    dayList: z.array(z.object({ date: IsoDate, amount: z.number() })),
    available: z.number(),
    afterApproval: z.number(),
    plannedVisits: z.number().int(),
    documentRequired: z.boolean(),
    overlapping: z.uuid().nullable(),
    /** true: `available` and `afterApproval` count days that are not posted yet; `parts` says which */
    expected: z.boolean().optional(),
    /** One for each leave year of the request: when it has days in more than one, or when `expected` */
    parts: z.array(LeaveBalancePart).optional(),
  })
  .meta({ id: 'LeavePreview' });
