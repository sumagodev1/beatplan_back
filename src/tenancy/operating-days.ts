import { Prisma } from '../generated/prisma/client.js';
import { OPERATING_STATUSES } from './tenant-access.js';

/**
 * The days of `days` (an SQL expression of type `date[]`) on which the organization did not operate from the start to
 * the end of the day in its time zone `tz`: nobody could sign in or check in (P11-K69, decided 2026-12-29). One rule for
 * the day close of the register and the KPI facts, so the figures never show absences the register does not have.
 *
 * The status at the start of the day is the latest row of `tenant_status_history` before it; before the first row its
 * `from_status`; without any row the organization's status now. A day counts as a working day as soon as the
 * organization operated at any moment of it (a change during the day to an operating status). Operating:
 * {@link OPERATING_STATUSES}. Returns one column `day`.
 */
export function idleDaysSql(tenantId: string, days: Prisma.Sql, tz: string): Prisma.Sql {
  const operating = [...OPERATING_STATUSES];
  return Prisma.sql`
    SELECT d.day FROM unnest(${days}) AS d(day)
     CROSS JOIN LATERAL (SELECT (d.day::timestamp AT TIME ZONE ${tz}) AS s,
                                ((d.day + 1)::timestamp AT TIME ZONE ${tz}) AS e) w
     WHERE NOT (COALESCE(
             (SELECT h.to_status::text FROM tenant_status_history h
               WHERE h.tenant_id = ${tenantId}::uuid AND h.created_at <= w.s ORDER BY h.created_at DESC LIMIT 1),
             (SELECT h.from_status::text FROM tenant_status_history h
               WHERE h.tenant_id = ${tenantId}::uuid AND h.created_at > w.s ORDER BY h.created_at LIMIT 1),
             (SELECT t.status::text FROM tenants t WHERE t.id = ${tenantId}::uuid)) = ANY(${operating}::text[]))
       AND NOT EXISTS (SELECT 1 FROM tenant_status_history h
                        WHERE h.tenant_id = ${tenantId}::uuid AND h.created_at > w.s AND h.created_at < w.e
                          AND h.to_status::text = ANY(${operating}::text[]))`;
}
