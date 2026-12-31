import { outsideTx } from '../../src/prisma/tx-scope.js';
import { AppError } from '../../src/common/errors/app-error.js';
import { Prisma } from '../../src/generated/prisma/client.js';
import type { ExportSource } from '../../src/insights/exports/source.js';
import { scopeHashOf } from '../../src/insights/exports/subjects.js';
import { PERM } from '../../src/rbac/permission-keys.js';
import { storedScope, type ScopeService, type Visible } from '../../src/rbac/scope.service.js';

/** Export sources for tests only (B7a); the product's first one is the customer list (B7b). */

/** `people`: every row is about another person (its number as an id) */
export type NumbersDef = { rows: number; pauseMs: number; people?: boolean };
const personOf = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
export type Hooks = {
  /** Called before each batch, outside its rows (barriers, failures) */
  beforeBatch?: (after: number, attempt: number) => Promise<void> | void;
  /** Seconds the counting query sleeps */
  countSleep?: number;
  /** SQL run inside the batch */
  sql?: Prisma.Sql;
  stillValid?: (attempt: number) => boolean;
  /** Everything the person may see, as the frame compares it for files about very many people */
  scopeHash?: () => string;
  mayDownload?: () => boolean;
};

/** `rows` generated rows: a table of any size without having to store it. */
export function numbersSource(hooks: Hooks = {}): ExportSource<NumbersDef, { person: string }, number> {
  return {
    key: 'test.numbers',
    access: {
      requires: () => ['report.standard.view'],
      modules: () => ['reports'],
      grant: (_tx, viewer) => Promise.resolve({ person: viewer.auth.userId }),
      scopeType: () => 'ORG',
      scopeHash: () => Promise.resolve(hooks.scopeHash?.() ?? 'same'),
      stillValid: (_tx, _v, job) => Promise.resolve(hooks.stillValid?.(job.attempt) ?? true),
      mayDownload: () => Promise.resolve(hooks.mayDownload?.() ?? true),
    },
    prepare: (_tx, _viewer, input) => {
      const i = input as Partial<NumbersDef>;
      if (!Number.isInteger(i.rows) || i.rows! < 0)
        throw new AppError('VALIDATION_FAILED', 'rows', [{ path: 'source.rows', code: 'INVALID' }]);
      return Promise.resolve({
        definition: { rows: i.rows!, pauseMs: i.pauseMs ?? 0, people: i.people ?? false },
        title: 'Numbers',
        columns: [
          { key: 'n', label: 'No.', type: 'NUMBER' as const },
          { key: 'name', label: '=Name', type: 'TEXT' as const },
          { key: 'day', label: 'Day', type: 'DATE' as const },
          { key: 'at', label: 'Time', type: 'DATETIME' as const },
          { key: 'amount', label: 'Amount', type: 'MONEY' as const },
          { key: 'pct', label: 'Share', type: 'PERCENT' as const },
          { key: 'city', label: 'City', type: 'TEXT' as const },
          { key: 'note', label: 'Remark', type: 'TEXT' as const },
        ],
        info: [{ label: 'Rows asked for', value: String(i.rows) }],
      });
    },
    // its keys are those of its screen
    narrower: () => false,
    countQuery: (_g, d) =>
      hooks.countSleep
        ? Prisma.sql`SELECT n FROM generate_series(1, ${d.rows}::int) n WHERE pg_sleep(${hooks.countSleep}::float8) IS NOT NULL`
        : Prisma.sql`SELECT n FROM generate_series(1, ${d.rows}::int) n`,
    batch: async (tx, { grant, job, after, limit }) => {
      const from = after ?? 0;
      // stands for what others do meanwhile, so it does not belong to the transaction of this batch
      await outsideTx(() => hooks.beforeBatch?.(from, job.attempt));
      if (hooks.sql) await tx.$executeRaw(hooks.sql);
      const { rows: total, pauseMs } = job.definition;
      const rows = await tx.$queryRaw<
        { n: number; name: string; day: string; at: Date; amount: string; pct: number }[]
      >`
        SELECT n, 'Customer ' || n || ' ग्राहक' AS name, to_char(DATE '2026-01-01' + n % 365, 'YYYY-MM-DD') AS day,
               TIMESTAMPTZ '2026-01-01 04:00:00Z' + make_interval(mins => n) AS at,
               ((n % 100000)::numeric / 7)::numeric(12, 2)::text AS amount, (n % 101)::int AS pct,
               pg_sleep(${pauseMs / 1000}::float8 * (n = ${from + 1})::int)::text AS pause
          FROM generate_series(${from + 1}::int, ${Math.min(from + limit, total)}::int) n ORDER BY n`;
      return {
        rows: rows.map((r) => [r.n, r.name, r.day, r.at, r.amount, r.pct, 'पुणे', `Remark of visit ${r.n}, "quoted"`]),
        next: from + limit < total ? from + limit : null,
        subjects: {
          userIds: job.definition.people ? rows.map((r) => personOf(r.n)) : [grant.person],
          customerIds: [],
          nodeIds: [],
        },
      };
    },
  };
}

/** Customers of the organization inside the person's scope: real rows, real RLS, keyset by code and id. */
export function customersSource(
  scope: ScopeService,
  asked: { customerIds: string[] }[] = [],
): ExportSource<{ all: true }, Visible, [string, string]> {
  return {
    key: 'test.customers',
    access: {
      requires: () => [PERM.customerView],
      modules: () => ['reports'],
      grant: (_tx, viewer) => Promise.resolve(scope.visible(viewer.auth, PERM.customerView)),
      scopeType: (g) => storedScope(g),
      scopeHash: (tx, _v, _d, g) => scopeHashOf(scope, tx, g),
      stillValid: (_tx, _v, job) => Promise.resolve(asked.push(job.subjects) > 0),
      mayDownload: (_tx, _v, job) => Promise.resolve(asked.push(job.subjects) > 0),
    },
    prepare: () =>
      Promise.resolve({
        definition: { all: true as const },
        title: 'Customers',
        columns: [
          { key: 'code', label: 'Code', type: 'TEXT' as const },
          { key: 'name', label: 'Name', type: 'TEXT' as const },
        ],
      }),
    // its keys are those of its screen
    narrower: () => false,
    countQuery: (g) =>
      Prisma.sql`SELECT c.id FROM customers c WHERE c.deleted_at IS NULL AND ${scope.customerSql(g, 'c')}`,
    batch: async (tx, { grant, after, limit }) => {
      const rows = await tx.$queryRaw<{ id: string; code: string; name: string }[]>`
        SELECT c.id::text, c.code, c.name FROM customers c
         WHERE c.deleted_at IS NULL AND ${scope.customerSql(grant, 'c')}
           ${after ? Prisma.sql`AND (c.code, c.id) > (${after[0]}, ${after[1]}::uuid)` : Prisma.empty}
         ORDER BY c.code, c.id LIMIT ${limit}`;
      const last = rows.at(-1);
      return {
        rows: rows.map((r) => [r.code, r.name]),
        next: rows.length === limit ? [last!.code, last!.id] : null,
        subjects: { userIds: [], customerIds: rows.map((r) => r.id), nodeIds: [] },
      };
    },
  };
}
