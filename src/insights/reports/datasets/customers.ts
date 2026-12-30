import { Injectable, type OnModuleInit } from '@nestjs/common';
import { Prisma } from '../../../generated/prisma/client.js';
import { PeriodFactsService } from '../../facts/period-facts.service.js';
import { codesOf, ReportDatasets } from '../report-datasets.js';
import { ReportAccess } from '../report-access.js';
import type { ReportDataset, ReportRun } from '../report-types.js';

/** What can be asked of a customer in the period; several = one of them is enough */
const STATES: Readonly<Record<string, (visits: Prisma.Sql) => Prisma.Sql>> = {
  DUE: () => Prisma.sql`x.due`,
  COVERED: () => Prisma.sql`(x.due AND x.visited)`,
  DUE_NOT_COVERED: () => Prisma.sql`(x.due AND NOT x.visited)`,
  // coverage itself says it of a due customer; of the others it is news about visits, for whoever may see those
  NOT_VISITED: (visits) => Prisma.sql`(NOT x.visited AND (x.due OR ${visits}))`,
  NO_INTERVAL: () => Prisma.sql`x.every IS NULL`,
};

/** The visits of customer `c` are open to the caller: the gate of the column with their number. */
const visitsOpen = (run: ReportRun, access: ReportAccess): Prisma.Sql => {
  const gate = run.columnOpen.get('visits');
  return gate ? access.customer(gate, 'c') : Prisma.sql`FALSE`;
};

/**
 * RPT-10: the customers behind the coverage figure, one row each, with the person and the territory of the last counted
 * day. Nothing after the period is said about them.
 */
const coverage = (periods: PeriodFactsService, access: ReportAccess): ReportDataset => ({
  key: 'customers.coverage',
  subject: 'CUSTOMER',
  customer: 'customer',
  once: true,
  columns: [
    'customer',
    'class',
    'territory',
    'assigned',
    'interval',
    'last_before',
    'due',
    'visits',
    'covered',
    'coverage',
    'last_visit',
    'days_since',
    'next_due',
    'phone',
  ],
  extra: ['__due', '__covered'],
  filters: ['state', 'class', 'type'],
  // "visited" or "not visited" is read from the visits, by what of them is open to the caller (`visitsOpen`)
  filterUses: { state: 'visits' },
  figures: true,
  async source(run, tx) {
    const [state, cls, type] = ['state', 'class', 'type'].map((k) => codesOf(run, k));
    const asked = (state ?? []).flatMap((s) => STATES[s]?.(visitsOpen(run, access)) ?? []);
    return Prisma.sql`
      SELECT x.customer_id::text AS key, x.user_id, x.day, x.customer_id AS customer, x.territory_node_id AS "__territory",
             c.customer_class AS class, (SELECT n.name FROM hierarchy_nodes n WHERE n.id = x.territory_node_id) AS territory,
             (SELECT u.full_name FROM users u WHERE u.id = x.user_id) AS assigned, x.every AS interval, x.last_before,
             CASE WHEN x.every IS NOT NULL THEN x.due END AS due, x.visits::int AS visits,
             CASE WHEN x.every IS NOT NULL THEN x.due AND x.visited END AS covered,
             CASE WHEN x.due THEN CASE WHEN x.visited THEN 100 ELSE 0 END END AS coverage,
             x.last_visit, x.day - x.last_visit AS days_since, x.last_visit + x.every AS next_due, c.phone,
             x.due::int AS "__due", (x.due AND x.visited)::int AS "__covered"
        FROM ${await periods.customersSql(tx, run.c.auth.tenantId, run.days, run.c.today)} x
        JOIN customers c ON c.id = x.customer_id
       WHERE TRUE ${asked.length ? Prisma.sql`AND (${Prisma.join(asked, ' OR ')})` : Prisma.empty}
         ${cls ? Prisma.sql`AND c.customer_class = ANY(${cls}::text[])` : Prisma.empty}
         ${type ? Prisma.sql`AND c.customer_type = ANY(${type}::text[])` : Prisma.empty}
         ${
           run.beatId
             ? Prisma.sql`AND EXISTS (SELECT 1 FROM beat_customers bc WHERE bc.customer_id = c.id AND bc.beat_id = ${run.beatId}::uuid)`
             : Prisma.empty
         }`;
  },
  totals: (_run, r) => ({
    coverage: {
      value: Prisma.sql`round(100.0 * sum(${r('__covered')}) / NULLIF(sum(${r('__due')}), 0), 2)`,
    },
  }),
});

@Injectable()
export class CustomerReports implements OnModuleInit {
  constructor(
    private readonly datasets: ReportDatasets,
    private readonly periods: PeriodFactsService,
    private readonly access: ReportAccess,
  ) {}

  onModuleInit(): void {
    this.datasets.register(coverage(this.periods, this.access));
  }
}
