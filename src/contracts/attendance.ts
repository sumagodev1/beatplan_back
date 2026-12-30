import { z } from 'zod';
import { inYearRangeRule, IsoDate, IsoDateTime } from './common.js';
import { FileMeta } from './files.js';
import { AttendanceRecord } from './records.js';

/** PHASE9_CONTRACT §3 (attendance + corrections). Shapes recorded in §11.3. */

const Labels = z.record(z.string(), z.string());
const Month = z
  .string()
  .regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'Expected YYYY-MM')
  .refine(...inYearRangeRule);

export const MobileAttendanceToday = z
  .object({
    date: IsoDate,
    day: AttendanceRecord.nullable(),
    shift: z
      .object({ code: z.string(), start: z.string(), end: z.string(), graceMinutes: z.number().int() })
      .nullable(),
    policy: z.object({
      selfieRequired: z.boolean(),
      selfieMissingAction: z.string(),
      geofenceRequired: z.boolean(),
      anchor: z.string(),
      radiusM: z.number(),
      outsideAction: z.string(),
      offlineAllowed: z.boolean(),
      autoCheckoutTime: z.string(),
      trackBreaks: z.boolean(),
    }),
    anchors: z.array(
      z.object({ kind: z.string(), name: z.string(), lat: z.number(), lng: z.number(), radiusM: z.number() }),
    ),
    /** review L7: `label` = holiday name / leave type code; null for WEEKLY_OFF (clients translate `kind`) */
    nonWorking: z.object({ kind: z.enum(['HOLIDAY', 'WEEKLY_OFF', 'LEAVE']), label: z.string().nullable() }).nullable(),
  })
  .meta({ id: 'MobileAttendanceToday' });

export const DaySummaryQuery = z.object({ date: IsoDate.optional() });
export const DaySummary = z
  .object({
    date: IsoDate,
    checkInAt: z.string().nullable(),
    workedMinutes: z.number().int().nullable(),
    visits: z.object({
      planned: z.number().int(),
      completed: z.number().int(),
      /** completed = plannedDone + unplannedDone (§11.11, the KPI's planned definition) */
      plannedDone: z.number().int(),
      unplannedDone: z.number().int(),
      missed: z.number().int(),
      pending: z.number().int(),
      unplanned: z.number().int(),
      productive: z.number().int(),
    }),
    /** my tasks: due today (open), closed today, overdue (open) */
    tasks: z.object({ due: z.number().int(), done: z.number().int(), overdue: z.number().int() }).nullable(),
    /** stored GPS day summary (null until the day is summarised) */
    distanceKm: z.number().nullable(),
    openExceptions: z.number().int(),
    /** amount of my draft expense items dated that day (null when none) */
    draftExpenseAmount: z.number().nullable(),
  })
  .meta({ id: 'DaySummary' });

export const AttendanceHistoryQuery = z.object({ month: Month });

// ───────────────────────────── corrections (§3.4) ─────────────────────────────

export const CORRECTION_KINDS = [
  'MISSED_CHECK_IN',
  'MISSED_CHECK_OUT',
  'WRONG_TIME',
  'MARK_PRESENT',
  'WORK_TYPE',
] as const;
export const AttendanceCorrectionCreate = z
  .object({
    /** client id (offline sync CREATE uses the operation's entityId); optional online */
    id: z.uuid().optional(),
    date: IsoDate,
    kind: z.enum(CORRECTION_KINDS),
    requestedCheckInAt: IsoDateTime.nullish(),
    requestedCheckOutAt: IsoDateTime.nullish(),
    workTypeCode: z.string().max(64).nullish(),
    reasonCode: z.string().min(1).max(64),
    remark: z.string().max(2000).nullish(),
    evidenceFileIds: z.array(z.uuid()).max(5).optional(),
  })
  .meta({ id: 'AttendanceCorrectionCreate' });
/**
 * Web request (review UI H5, §11.12): `userId` = file the correction ON BEHALF of a person in my
 * `att.correction.approve` scope (it goes through the same workflow; I can never decide it myself). Omitted = my own.
 */
export const AttendanceCorrectionAdminCreate = AttendanceCorrectionCreate.extend({ userId: z.uuid().optional() }).meta({
  id: 'AttendanceCorrectionAdminCreate',
});

export const AttendanceCorrectionRow = z
  .object({
    id: z.uuid(),
    userId: z.uuid(),
    userName: z.string().nullable(),
    date: IsoDate,
    dayId: z.uuid().nullable(),
    kind: z.enum(CORRECTION_KINDS),
    requested: z.object({
      checkInAt: z.string().nullable(),
      checkOutAt: z.string().nullable(),
      workTypeCode: z.string().nullable(),
    }),
    original: z.object({
      checkInAt: z.string().nullable(),
      checkOutAt: z.string().nullable(),
      workTypeCode: z.string().nullable(),
      statusCode: z.string().nullable(),
    }),
    reasonCode: z.string(),
    reasonLabels: Labels,
    remark: z.string().nullable(),
    evidenceFileIds: z.array(z.uuid()),
    status: z.string(),
    statusLabels: Labels,
    approvalRequestId: z.uuid().nullable(),
    /**
     * Who filed it (§11.12, web round 7): the employee for their own request, else the person who filed it on their
     * behalf — that person can never decide it (clients hide Approve / Reject when requestedBy = me).
     */
    requestedBy: z.uuid(),
    requestedByName: z.string().nullable(),
    decidedBy: z.uuid().nullable(),
    decidedByName: z.string().nullable(),
    decidedAt: z.string().nullable(),
    decisionComment: z.string().nullable(),
    version: z.number().int(),
    createdAt: z.string(),
  })
  .meta({ id: 'AttendanceCorrectionRow' });
export type AttendanceCorrectionRow = z.infer<typeof AttendanceCorrectionRow>;

export const CorrectionDecisionRequest = z
  .object({
    decision: z.enum(['APPROVE', 'REJECT']),
    version: z.number().int().min(1),
    comment: z.string().max(2000).nullish(),
  })
  .meta({ id: 'CorrectionDecisionRequest' });
export const CorrectionCancelRequest = z
  .object({ version: z.number().int().min(1), comment: z.string().max(2000).nullish() })
  .meta({ id: 'CorrectionCancelRequest' });

export const CorrectionListQuery = z.object({
  status: z.string().max(32).optional(),
  userId: z.uuid().optional(),
  from: IsoDate.optional(),
  to: IsoDate.optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(200).default(50),
});

// ───────────────────────────── web reads (§3.5) ─────────────────────────────

export const AttendanceRegisterQuery = z.object({
  from: IsoDate,
  to: IsoDate,
  userId: z.uuid().optional(),
  nodeId: z.uuid().optional(),
  teamId: z.uuid().optional(),
  statusCode: z.string().max(64).optional(),
  flag: z.string().max(64).optional(),
  q: z.string().max(100).optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(200).default(50),
});
export const AttendanceRegisterRow = z
  .object({
    userId: z.uuid(),
    userName: z.string(),
    employeeCode: z.string().nullable(),
    nodeName: z.string().nullable(),
    days: z.array(
      z.object({
        date: IsoDate,
        dayId: z.uuid().nullable(),
        statusCode: z.string().nullable(),
        statusCodes: z.array(z.string()),
        checkInAt: z.string().nullable(),
        checkOutAt: z.string().nullable(),
        workedMinutes: z.number().int().nullable(),
        lateMinutes: z.number().int().nullable(),
        flags: z.array(z.string()),
        correctionPending: z.boolean(),
        leaveTypeCode: z.string().nullable(),
        /** Phase 10 (§7.4): when "Start field work" was recorded (null = not yet / step not used) */
        fieldWorkStartedAt: z.string().nullable().optional(),
        /** Phase 11 B4b (§2.9, additive): the half of an approved half-day leave; null = none or a full day */
        leavePart: z.enum(['MORNING', 'AFTERNOON']).nullable().optional(),
      }),
    ),
    totals: z.object({
      present: z
        .number()
        .int()
        .describe(
          'Days whose status kinds include PRESENT (not late, early exit or half day). Not the number of days attended: see `attended`.',
        ),
      absent: z.number().int(),
      late: z.number().int(),
      earlyExit: z.number().int(),
      halfDay: z.number().int(),
      leave: z
        .number()
        .int()
        .describe(
          'Leave days WITHOUT a check-in (a worked leave day is in `attended`, `halfDayLeave` / `workedOnOffDay`).',
        ),
      weeklyOff: z.number().int().describe('Weekly off days without a check-in.'),
      holiday: z.number().int().describe('Holidays without a check-in.'),
      onDuty: z.number().int(),
      workedMinutes: z.number().int(),
      /**
       * Review H1 #2 (additive). Every day with a final status is in exactly one of attended / absent / leave /
       * weeklyOff / holiday; a day without a status yet is in none.
       */
      attended: z
        .number()
        .int()
        .describe(
          'Days worked: a check-in (or marked present by a correction) whose primary status is not ABSENT — late, early exit, half day, on duty and worked leave / off days included. Use this for "days present"; `present` counts only days whose status kind is PRESENT (a late day is not).',
        ),
      halfDayLeave: z
        .number()
        .int()
        .describe(
          'Days worked with an approved half-day leave: in `attended`, or in `absent` when the day was closed as ABSENT (too little work); never in `leave`.',
        ),
      workedOnOffDay: z
        .number()
        .int()
        .describe(
          'Days worked although full-day leave, weekly off or holiday: in `attended`, or in `absent` when the day was closed as ABSENT; never in `leave` / `weeklyOff` / `holiday`.',
        ),
      /** Phase 11 (additive): half-day leave without a check-in is half a leave day */
      leaveDays: z
        .number()
        .multipleOf(0.5)
        .min(0)
        .describe(
          'The `leave` days counted in days: a full-day leave without a check-in is 1, a half-day leave without a check-in is 0.5. Show this as the leave total; `leave` stays the number of such days.',
        ),
      halfDayLeaveNotWorked: z
        .number()
        .int()
        .describe(
          'How many of the `leave` days were a half-day leave without a check-in (each 0.5 in `leaveDays`). The other half of such a day was not worked: 0.5 in `absentDays` (not in `absent`, which counts days).',
        ),
      /** Phase 11 B4b (§2.9, additive): absence in days, as the KPI facts count it */
      absentDays: z
        .number()
        .multipleOf(0.5)
        .min(0)
        .optional()
        .describe(
          'Absence counted in days, as Attendance % counts it: an `absent` day is 1, or its share when it has approved leave (a half day 0.5, the other 0.5 in `leaveDays`); a half-day leave without a check-in adds 0.5. A day closed ABSENT counts only in `absent`, also when it was worked (never in present, late, early exit, half day or on duty). An ABSENT row on a day that is no working day of the person (weekly off, holiday, before the first or after the last day) is in no total.',
        ),
    }),
  })
  .meta({ id: 'AttendanceRegisterRow' });

// ───────────────────────────── own days on the web (review M7 / §11.12) ─────────────────────────────

export const MyAttendanceQuery = z.object({ from: IsoDate, to: IsoDate });
export const MyAttendanceDay = z
  .object({
    date: IsoDate,
    /** null = no attendance row for the date (yet) */
    dayId: z.uuid().nullable(),
    statusCode: z.string().nullable(),
    statusCodes: z.array(z.string()),
    checkInAt: z.string().nullable(),
    checkOutAt: z.string().nullable(),
    workedMinutes: z.number().int().nullable(),
    lateMinutes: z.number().int().nullable(),
    flags: z.array(z.string()),
    correctionPending: z.boolean(),
    leaveTypeCode: z.string().nullable(),
    /** Phase 11 B4b (§2.9, additive): the half of an approved half-day leave; null = none or a full day */
    leavePart: z.enum(['MORNING', 'AFTERNOON']).nullable().optional(),
    /** calendar of the date: HOLIDAY (label = holiday name) / WEEKLY_OFF (label null), null = working day */
    nonWorking: z.object({ kind: z.enum(['HOLIDAY', 'WEEKLY_OFF']), label: z.string().nullable() }).nullable(),
    /** the employee's resolved shift of the date (correction dialog defaults), null = none configured */
    shift: z
      .object({ code: z.string(), start: z.string(), end: z.string(), graceMinutes: z.number().int() })
      .nullable(),
    /** expected window of the date (shift, else the policy working hours), ISO instants */
    expectedStart: z.string(),
    expectedEnd: z.string(),
  })
  .meta({ id: 'MyAttendanceDay' });
export const MyAttendance = z
  .object({
    userId: z.uuid(),
    from: IsoDate,
    to: IsoDate,
    /** every date of the range, oldest first */
    days: z.array(MyAttendanceDay),
    totals: AttendanceRegisterRow.shape.totals,
  })
  .meta({ id: 'MyAttendance' });

export const TEAM_DAY_STATES = [
  'NOT_STARTED',
  'CHECKED_IN',
  'ON_BREAK',
  'CHECKED_OUT',
  'ON_LEAVE',
  'OFF_DAY',
  'ABSENT',
] as const;
export const AttendanceTeamTodayQuery = z.object({
  nodeId: z.uuid().optional(),
  teamId: z.uuid().optional(),
  state: z.enum(TEAM_DAY_STATES).optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(500).default(200),
});
export const AttendanceTeamToday = z
  .object({
    date: IsoDate,
    counts: z.object({
      checkedIn: z.number().int(),
      notCheckedIn: z.number().int(),
      onBreak: z.number().int(),
      checkedOut: z.number().int(),
      onLeave: z.number().int(),
      offDay: z.number().int(),
      late: z.number().int(),
      absent: z.number().int(),
    }),
    people: z.array(
      z.object({
        userId: z.uuid(),
        userName: z.string(),
        state: z.enum(TEAM_DAY_STATES),
        checkInAt: z.string().nullable(),
        lateMinutes: z.number().int().nullable(),
        flags: z.array(z.string()),
        workTypeCode: z.string().nullable(),
      }),
    ),
    total: z.number().int(),
    page: z.number().int(),
    pageSize: z.number().int(),
  })
  .meta({ id: 'AttendanceTeamToday' });

export const AttendanceEventRow = z
  .object({
    id: z.uuid(),
    kind: z.string(),
    at: z.string(),
    serverAt: z.string(),
    clientAt: z.string().nullable(),
    lat: z.number().nullable(),
    lng: z.number().nullable(),
    accuracyM: z.number().nullable(),
    geofence: z.record(z.string(), z.unknown()).nullable(),
    source: z.string(),
    actorUserId: z.uuid().nullable(),
    data: z.record(z.string(), z.unknown()),
  })
  .meta({ id: 'AttendanceEventRow' });

export const AttendanceDayDetail = z
  .object({
    day: AttendanceRecord,
    userId: z.uuid(),
    userName: z.string(),
    events: z.array(AttendanceEventRow),
    corrections: z.array(AttendanceCorrectionRow),
    selfie: FileMeta.nullable(),
    /**
     * §4.2d (B6d): a position of the day (check-in, check-out, an event, the selfie's EXIF) was left out for this caller;
     * the screen shows the office's place with its radius instead. Sent only when true.
     */
    positionsHidden: z.literal(true).optional(),
    /** completed = plannedDone + unplannedDone (§11.11) */
    visits: z.object({
      planned: z.number().int(),
      completed: z.number().int(),
      plannedDone: z.number().int(),
      unplannedDone: z.number().int(),
    }),
  })
  .meta({ id: 'AttendanceDayDetail' });

export const AttendanceExportRequest = z
  .object({
    from: IsoDate,
    to: IsoDate,
    nodeId: z.uuid().optional(),
    /** CSV only in this build (XLSX: GAPS) */
    format: z.enum(['CSV']).default('CSV'),
    profile: z.string().max(64).optional(),
  })
  .meta({ id: 'AttendanceExportRequest' });
export const ExportJobView = z
  .object({
    id: z.uuid(),
    kind: z.string(),
    status: z.string(),
    rowCount: z.number().int(),
    fileId: z.uuid().nullable(),
    fileName: z.string().nullable(),
    createdAt: z.string(),
    finishedAt: z.string().nullable(),
  })
  .meta({ id: 'ExportJobView' });
