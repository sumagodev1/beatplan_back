import { z } from 'zod';
import { IsoDate } from './common.js';
import { LIVE_STATUSES } from './tracking.js';

/** PHASE9_CONTRACT §10.1 — team live tree (web MG-02 + phone, Phase 10). */
export const TeamLiveQuery = z.object({
  /** default: me; must be me or someone in my scope */
  rootUserId: z.uuid().optional(),
  /** reporting levels below the root (reports-to chain) */
  depth: z.coerce.number().int().min(1).max(6).default(2),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(200).default(50),
});

const Ref = z.object({ id: z.uuid(), name: z.string() });
export const TEAM_LIVE_FLAGS = [
  'LATE',
  'NOT_CHECKED_IN',
  'OFFLINE',
  'GPS_OFF',
  'MOCK_LOCATION',
  'TASKS_OVERDUE',
  'EXCEPTIONS_OPEN',
] as const;

export const TeamLivePerson = z
  .object({
    userId: z.uuid(),
    name: z.string(),
    employeeCode: z.string().nullable(),
    /** level of the primary reporting node (organization terminology, English label) */
    levelName: z.string().nullable(),
    managerUserId: z.uuid().nullable(),
    /** 1 = reports to the root */
    depth: z.number().int(),
    directReports: z.number().int(),
    /** null when the caller lacks att.record.view or the attendance module is off */
    attendance: z
      .object({
        state: z.enum(['NOT_CHECKED_IN', 'CHECKED_IN', 'ON_BREAK', 'CHECKED_OUT']),
        checkInAt: z.string().nullable(),
        lateMinutes: z.number().int().nullable(),
      })
      .nullable(),
    /** null without gps.live.view / gps_tracking */
    tracking: z
      .object({
        status: z.enum(LIVE_STATUSES),
        lastSeenAt: z.string().nullable(),
        batteryPct: z.number().int().nullable(),
      })
      .nullable(),
    /** today; null without visit.record.view / visits */
    visits: z
      .object({
        planned: z.number().int(),
        done: z.number().int(),
        /** done = plannedDone + unplannedDone; planned = a live plan item points at the visit (own daily plans included, a moved visit once — the KPI definition, `visitPlannedSql`) */
        plannedDone: z.number().int(),
        unplannedDone: z.number().int(),
        missed: z.number().int(),
        inProgress: z.number().int(),
      })
      .nullable(),
    /** null without task.record.view / tasks */
    tasks: z.object({ overdue: z.number().int() }).nullable(),
    /** null without exception.record.view / beat_planning */
    exceptions: z.object({ open: z.number().int() }).nullable(),
    /** only from the blocks shown */
    flags: z.array(z.enum(TEAM_LIVE_FLAGS)),
  })
  .meta({ id: 'TeamLivePerson' });

export const TeamLiveTree = z
  .object({
    generatedAt: z.string(),
    root: Ref,
    people: z.array(TeamLivePerson),
    total: z.number().int(),
    page: z.number().int(),
    pageSize: z.number().int(),
  })
  .meta({ id: 'TeamLiveTree' });

/**
 * Phase 10 (PHASE10_CONTRACT §11.9.2): Home card — counts of the whole team below me (the people of the live tree, no
 * paging). Each block null without its permission / module; it counts only the people inside that permission's scope.
 */
export const TeamLiveSummaryQuery = z.object({
  depth: z.coerce.number().int().min(1).max(6).default(2),
});
const N = z.number().int();
export const TeamLiveSummary = z
  .object({
    generatedAt: z.string(),
    total: N,
    attendance: z.object({ checkedIn: N, onBreak: N, checkedOut: N, notCheckedIn: N, late: N }).nullable(),
    tracking: z.object({ live: N, stale: N, offline: N, gpsOff: N, notTracking: N }).nullable(),
    /** done = plannedDone + unplannedDone (§11.11, `visitPlannedSql`) */
    visits: z.object({ planned: N, done: N, plannedDone: N, unplannedDone: N, missed: N, inProgress: N }).nullable(),
    tasks: z.object({ overdue: N }).nullable(),
    exceptions: z.object({ open: N }).nullable(),
  })
  .meta({ id: 'TeamLiveSummary' });

/** Bootstrap `team` block (§10.1): whether the user leads anyone (phone shows the team tab in Phase 10). */
export const BootstrapTeam = z
  .object({ hasTeam: z.boolean(), directCount: z.number().int(), subtreeCount: z.number().int() })
  .meta({ id: 'BootstrapTeam' });

// ───────────────────────────── Phase 10: member day on the phone (PHASE10_CONTRACT §7.2) ─────────────────────────────

export const TeamMemberDayQuery = z.object({ date: IsoDate.optional() }).meta({ id: 'TeamMemberDayQuery' });

/**
 * GET /mobile/team/members/:userId/day — one team member's day. Each block is present only when the caller holds its
 * permission (+ module) AND the member is inside that permission's data scope; otherwise null. A member outside every
 * block's scope → 404.
 */
export const TeamMemberDay = z
  .object({
    user: z.object({ id: z.uuid(), name: z.string(), employeeCode: z.string() }),
    date: z.string(),
    /** att.record.view + module attendance; null = no block (or no permission) — a day not started is NOT_CHECKED_IN */
    attendance: z
      .object({
        state: z.enum(['NOT_CHECKED_IN', 'CHECKED_IN', 'ON_BREAK', 'CHECKED_OUT']),
        statusCode: z.string().nullable(),
        checkInAt: z.string().nullable(),
        checkOutAt: z.string().nullable(),
        flags: z.array(z.string()),
        /** download through GET /files/:id/download (files scope rules) */
        selfieFileId: z.uuid().nullable(),
      })
      .nullable(),
    /** visit.record.view + module visits: the member's visits of the day, plan order */
    visits: z
      .array(
        z.object({
          visitId: z.uuid(),
          customerId: z.uuid(),
          customerName: z.string().nullable(),
          statusCode: z.string(),
          plannedSequence: z.number().int().nullable(),
          checkInAt: z.string().nullable(),
          checkOutAt: z.string().nullable(),
          flags: z.array(z.string()),
          /** the caller may join it now (visit.joint.create, in progress or open today, not own, not joined) */
          joinable: z.boolean(),
        }),
      )
      .nullable(),
    /** task.record.view + module tasks: open tasks due on or before the day, and tasks due that day */
    tasks: z
      .array(
        z.object({
          id: z.uuid(),
          title: z.string(),
          statusCode: z.string(),
          dueAt: z.string(),
          overdue: z.boolean(),
        }),
      )
      .nullable(),
    /** exception.record.view + module beat_planning: the member's open exceptions (any date) */
    exceptions: z
      .array(
        z.object({
          id: z.uuid(),
          kind: z.string(),
          statusCode: z.string(),
          date: z.string(),
          customerName: z.string().nullable(),
        }),
      )
      .nullable(),
  })
  .meta({ id: 'TeamMemberDay' });
