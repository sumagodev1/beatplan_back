import { z } from 'zod';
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

/** Bootstrap `team` block (§10.1): whether the user leads anyone (phone shows the team tab in Phase 10). */
export const BootstrapTeam = z
  .object({ hasTeam: z.boolean(), directCount: z.number().int(), subtreeCount: z.number().int() })
  .meta({ id: 'BootstrapTeam' });
