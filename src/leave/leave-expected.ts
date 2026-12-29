import { attendanceEmployeeSql } from '../attendance/attendance-context.js';
import type { IsoDay } from '../common/dates.js';
import type { LeaveBalancePart } from '../contracts/leave.js';
import { Prisma } from '../generated/prisma/client.js';
import type { Tx } from '../prisma/prisma.service.js';
import {
  accrualAhead,
  availableOf,
  leaveYearOf,
  type LeaveTypeRule,
  monthOfLeaveYear,
  r2,
  yearEnd,
} from './leave-rules.js';

/** One leave year of one request; `firstDay` = first day of the leave in that year. */
export type ExpectedAsk = { userId: string; typeCode: string; year: number; firstDay: IsoDay; requested: number };
export type ExpectedBalance = LeaveBalancePart & {
  /** Days that are not posted yet are counted */
  expected: boolean;
  /** The year has not begun and nothing will be posted for it: only an administrator can add the days */
  notOpened: boolean;
};

type Figures = { opening: number; accrued: number; used: number; pending: number; adjusted: number };
type Row = {
  now: Figures | null;
  before: Figures | null;
  /** The year end of the year before is not posted */
  open: boolean;
  /** The accrual of the current month is posted */
  posted: boolean;
  /** leave.accrual posts for this person */
  served: boolean;
};

/**
 * What a person has in a leave year, with the days the job `leave.accrual` still has to post for it (P11-L1). Each part
 * counts until it is posted, so nothing changes at midnight before the job runs, and nothing counts twice:
 * - carry-forward: until the year before is closed; its days left now, up to the maximum of the type;
 * - accrual: of a year that has not begun, its months up to the one of the leave; of one that has just begun, its first
 *   month until that is posted.
 * Only for the next leave year and the one that runs now. Everything comes from one statement, so the job cannot post
 * between two reads.
 */
export async function expectedBalances(
  tx: Tx,
  asks: readonly ExpectedAsk[],
  types: ReadonlyMap<string, LeaveTypeRule & { active: boolean }>,
  startMonth: number,
  today: IsoDay,
): Promise<ExpectedBalance[]> {
  if (!asks.length) return [];
  const current = leaveYearOf(today, startMonth);
  const figures = (b: 'b' | 'p') => {
    const t = Prisma.raw(b);
    return Prisma.sql`CASE WHEN ${t}.id IS NOT NULL THEN jsonb_build_object('opening', ${t}.opening, 'accrued', ${t}.accrued,
      'used', ${t}.used, 'pending', ${t}.pending, 'adjusted', ${t}.adjusted) END`;
  };
  const rows = await tx.$queryRaw<Row[]>`
    SELECT ${figures('b')} AS now, ${figures('p')} AS before,
           (p.id IS NOT NULL AND p.closed_at IS NULL) AS open,
           EXISTS (SELECT 1 FROM leave_accruals l
                    WHERE l.user_id = a.user_id AND l.type_code = a.type_code AND l.year = a.year
                      AND l.kind = 'ACCRUAL' AND l.period_key = ${today.slice(0, 7)}) AS posted,
           EXISTS (SELECT 1 FROM users u
                    WHERE u.id = a.user_id AND u.status = 'ACTIVE' AND ${attendanceEmployeeSql(Prisma.sql`u.id`)}) AS served
      FROM unnest(${asks.map((a) => a.userId)}::uuid[], ${asks.map((a) => a.typeCode)}::text[],
                  ${asks.map((a) => a.year)}::int[]) WITH ORDINALITY AS a(user_id, type_code, year, n)
      LEFT JOIN leave_balances b ON b.user_id = a.user_id AND b.type_code = a.type_code AND b.year = a.year
      LEFT JOIN leave_balances p ON p.user_id = a.user_id AND p.type_code = a.type_code AND p.year = a.year - 1
     ORDER BY a.n`;
  return asks.map((a, i) => {
    const r = rows[i]!;
    const type = types.get(a.typeCode);
    const posted = r.now ? availableOf(r.now) : 0;
    let accrual = 0;
    let carryForward = 0;
    const next = a.year === current + 1;
    if (type?.active && r.served && (next || a.year === current)) {
      const month = monthOfLeaveYear(a.firstDay, startMonth);
      const first = monthOfLeaveYear(today, startMonth) === 1 && !r.posted ? 1 : 0;
      accrual = accrualAhead(type, next ? month : first, r.now?.accrued ?? 0);
      if (r.open && r.before) carryForward = yearEnd(type, availableOf(r.before)).carry;
    }
    const { year, requested } = a;
    const expected = accrual + carryForward > 0;
    return {
      year,
      requested,
      posted,
      accrual,
      carryForward,
      available: r2(posted + accrual + carryForward),
      expected,
      notOpened: a.year > current && !expected,
    };
  });
}

/**
 * `expected` and `parts` of an answer about one request (`list`: its leave years, the first one first). `parts` also
 * when every day is posted but the request touches more than one year: the sum hides that one year alone is short.
 * `counted`: the years the answer's `available` counts, when these are not all.
 */
export function expectedAnswer(
  list: readonly ExpectedBalance[],
  counted: readonly ExpectedBalance[] = list,
): { expected?: true; parts?: LeaveBalancePart[] } {
  const expected = counted.some((x) => x.expected);
  if (!expected && list.length < 2) return {};
  return {
    ...(expected ? { expected } : {}),
    parts: list.map(({ expected: _e, notOpened: _n, ...part }) => part),
  };
}
