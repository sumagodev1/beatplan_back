import { Prisma } from '../generated/prisma/client.js';

/**
 * Value of a numeric form field of a visit (PHASE11_CONTRACT §2.4 `dyn`): the latest submission of each form counts, an
 * empty field there is no value (an older submission is not used), and the same field in two forms is added. NULL = none.
 * The facts (`facts-sql.ts`) work the same rule out for many visits at once.
 */
export const visitFormValueSql = (visitId: Prisma.Sql, field: string): Prisma.Sql => Prisma.sql`(
  SELECT sum(CASE WHEN (l.data ->> ${field}) ~ '^-?[0-9]+(\\.[0-9]+)?$' THEN (l.data ->> ${field})::numeric END)
    FROM (SELECT DISTINCT ON (fs.form_key) fs.data FROM form_submissions fs
           WHERE fs.record_id = ${visitId} AND fs.entity_key = 'visit'
           ORDER BY fs.form_key, fs.created_at DESC, fs.id DESC) l)`;
