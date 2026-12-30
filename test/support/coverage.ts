import type { IsoDay } from '../../src/common/dates.js';
import type { Prisma } from '../../src/generated/prisma/client.js';
import { PeriodFactsService } from '../../src/insights/facts/period-facts.service.js';
import { PrismaService } from '../../src/prisma/prisma.service.js';
import type { Harness } from './harness.js';

export type CoverageDays = { id?: string; from: IsoDay; to: IsoDay; last: IsoDay };
export type CoverageRow = {
  id: string;
  person: string | null;
  territory: string | null;
  place: string | null;
  every: number | null;
  exists: boolean;
  due: boolean;
  visited: boolean;
  planned: boolean;
};
type Kept = boolean | 'HISTORY';
type Block = (...a: unknown[]) => Promise<Prisma.Sql>;

/**
 * Coverage of every customer, read from all visits ever made (`all`) and from those that can change the counts
 * (`counted`), for every way the server asks: whole organization, blocks of people, customers without a person, slices.
 */
export async function coverageBothWays(
  h: Harness,
  tenantId: string,
  d: CoverageDays,
  kept: Kept,
): Promise<{ name: string; all: CoverageRow[]; counted: CoverageRow[]; forgotten: number }[]> {
  const svc = h.app.get<unknown, { blockCte: Block }>(PeriodFactsService);
  const p = { id: d.id ?? '', kind: 'RANGE', start: d.from, end: d.to };
  return h.app.get(PrismaService).withTenant(
    tenantId,
    async (tx) => {
      const ids = (await tx.$queryRaw<{ id: string }[]>`SELECT id::text FROM customers ORDER BY id`).map((x) => x.id);
      const people = (
        await tx.$queryRaw<{ id: string }[]>`SELECT DISTINCT assigned_user_id::text AS id FROM customers
                                              WHERE assigned_user_id IS NOT NULL ORDER BY 1`
      ).map((x) => x.id);
      const half = { after: '00000000-0000-0000-0000-000000000000', upto: ids[Math.floor(ids.length / 2)] };
      const ways: [string, unknown, unknown][] = [
        ['organization', 'ALL', null],
        ['people', people, null],
        ['one person', people.slice(0, 1), null],
        ['without a person', null, null],
        ['a slice without a person', null, half],
      ];
      const out = [];
      for (const [name, who, slice] of ways) {
        const read = async (visits: 'ALL' | 'COUNTED') =>
          tx.$queryRaw<(CoverageRow & { old: boolean })[]>`
            ${await svc.blockCte(tx, tenantId, p, d.last, who, kept, slice, visits)}
            SELECT d.id::text, d.user_id::text AS person, d.territory_node_id::text AS territory,
                   (SELECT x.node_id::text FROM node_user_assignments x WHERE x.user_id = d.user_id AND x.is_primary
                       AND x.tree_key = 'ORG_REPORTING' AND daterange(x.effective_from, x.effective_to, '[]') @> ${d.last}::date
                   ) AS place,
                   d.every, d.exists_in_period AS exists, d.due, d.visited, d.planned, d.last_before IS NOT NULL AS old
              FROM d ORDER BY d.id`;
        const [a, b] = [await read('ALL'), await read('COUNTED')];
        const plain = (rows: typeof a): CoverageRow[] => rows.map(({ old: _old, ...x }) => x);
        const forgotten = a.filter((x) => x.old).length - b.filter((x) => x.old).length;
        out.push({ name, all: plain(a), counted: plain(b), forgotten });
      }
      return out;
    },
    { timeoutMs: 60_000 },
  );
}

/** Both ways must agree, customer by customer. Returns how many customers had only visits that the limit leaves out. */
export async function expectSameCoverage(h: Harness, tenantId: string, days: CoverageDays[], kept: Kept[]) {
  let forgotten = 0;
  for (const d of days)
    for (const k of kept)
      for (const x of await coverageBothWays(h, tenantId, d, k)) {
        expect(x.counted, `${x.name} ${d.from} to ${d.to} ${String(k)}`).toEqual(x.all);
        forgotten += x.forgotten;
      }
  return forgotten;
}
