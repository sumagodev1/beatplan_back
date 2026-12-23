import { Prisma } from '../generated/prisma/client.js';
import type { Tx } from '../prisma/prisma.service.js';

/**
 * Flag lists (`flags text[]`) are written as a change, never as a whole list (code review 3 C, P10-BF65).
 *
 * Evidence bookkeeping (file READY / MISSING hooks) changes a day's or a visit's flags without raising its version, so
 * a writer that read the row earlier and writes its whole flag list back would bring a cleared flag back or drop a flag
 * added meanwhile. Every writer therefore states what it adds and what it removes relative to the list it read; the
 * database applies that to the CURRENT list inside the UPDATE (the row lock of the UPDATE orders concurrent writers).
 */
export type FlagChange = { add: string[]; remove: string[] };

/**
 * What `after` adds to and removes from `before` (duplicates ignored). `asserted`: flags of `after` the writer
 * established itself just now (e.g. EVIDENCE_PENDING_UPLOAD for a file it referenced) — set even when `before` had them,
 * so a concurrent clear based on older facts cannot win.
 */
export function flagChange(
  before: readonly string[] | null | undefined,
  after: readonly string[],
  asserted: readonly string[] = [],
): FlagChange {
  const b = new Set(before ?? []);
  const a = new Set(after);
  return {
    add: [...a].filter((f) => !b.has(f) || asserted.includes(f)),
    remove: [...b].filter((f) => !a.has(f)),
  };
}

export const noFlagChange = (c: FlagChange) => !c.add.length && !c.remove.length;

/** SQL: `col` without `remove`, plus `add`, each flag once, existing order kept (new flags at the end). */
export function flagMergeSql(col: Prisma.Sql, add: Prisma.Sql, remove: Prisma.Sql): Prisma.Sql {
  return Prisma.sql`ARRAY(SELECT t.f FROM unnest(COALESCE(${col}, '{}'::text[]) || ${add}) WITH ORDINALITY AS t(f, o)
    WHERE t.f <> ALL(${remove}) GROUP BY t.f ORDER BY min(t.o))`;
}

const TABLES = { visits: Prisma.sql`visits`, attendance_days: Prisma.sql`attendance_days` } as const;
export type FlagTable = keyof typeof TABLES;

/**
 * Applies a flag change to one row. `touch`: also moves updated_at (pulled by phones); `bump`: also raises the version
 * (an edit). Returns the row's flags after the change, or null when nothing was written (no change / no row).
 */
export async function applyFlagChange(
  tx: Tx,
  table: FlagTable,
  id: string,
  change: FlagChange,
  o: { touch?: Date; bump?: boolean } = {},
): Promise<string[] | null> {
  if (noFlagChange(change)) return null;
  const rows = await tx.$queryRaw<{ flags: string[] }[]>`
    UPDATE ${TABLES[table]} SET flags = ${flagMergeSql(
      Prisma.sql`flags`,
      Prisma.sql`${change.add}::text[]`,
      Prisma.sql`${change.remove}::text[]`,
    )}
      ${o.touch ? Prisma.sql`, updated_at = ${o.touch}` : Prisma.empty}
      ${o.bump ? Prisma.sql`, version = version + 1` : Prisma.empty}
     WHERE id = ${id}::uuid
    RETURNING flags`;
  return rows[0]?.flags ?? null;
}

/** A parent row whose files are all uploaded never keeps EVIDENCE_PENDING_UPLOAD (P10-BF65 repair). */
const PENDING = 'EVIDENCE_PENDING_UPLOAD';
const nonePending = (parentType: string, id: Prisma.Sql) =>
  Prisma.sql`NOT EXISTS (SELECT 1 FROM file_metadata f WHERE f.parent_type = ${parentType} AND f.parent_id = ${id}
                            AND f.status = 'PENDING_UPLOAD' AND f.deleted_at IS NULL)`;

/**
 * Repair (repeatable, hourly with the file maintenance): clears EVIDENCE_PENDING_UPLOAD on rows of `table` whose files
 * of `parentType` are no longer waiting for an upload — rows left stuck by the race of code review 3 C. Each row is
 * locked first and judged again (a writer references its files before it writes the row); bookkeeping only (version
 * kept, updated_at moves so phones pull it). EVIDENCE_MISSING is never touched here (it also marks evidence that was
 * never taken). Returns the number of rows repaired.
 */
export async function repairPendingFlag(tx: Tx, table: FlagTable, parentType: string, limit = 500): Promise<number> {
  const rows = await tx.$queryRaw<{ id: string }[]>`
    SELECT t.id::text FROM ${TABLES[table]} t
     WHERE ${PENDING} = ANY(t.flags) AND ${nonePending(parentType, Prisma.sql`t.id`)}
     ORDER BY t.id LIMIT ${limit}`;
  let n = 0;
  for (const { id } of rows) {
    await tx.$queryRaw`SELECT 1 FROM ${TABLES[table]} WHERE id = ${id}::uuid FOR UPDATE`;
    const [ok] = await tx.$queryRaw<
      { ok: boolean }[]
    >`SELECT ${nonePending(parentType, Prisma.sql`${id}::uuid`)} AS ok`;
    if (ok?.ok && (await applyFlagChange(tx, table, id, { add: [], remove: [PENDING] }, { touch: new Date() }))) n++;
  }
  return n;
}
