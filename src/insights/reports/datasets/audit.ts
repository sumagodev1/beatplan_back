import { Injectable, type OnModuleInit } from '@nestjs/common';
import { Prisma } from '../../../generated/prisma/client.js';
import { ScopeService, seesAll, type Visible } from '../../../rbac/scope.service.js';
import { codesOf, ReportDatasets } from '../report-datasets.js';
import type { Tx } from '../../../prisma/prisma.service.js';
import { redactAudit } from '../../../common/audit/audit-redact.js';
import type { RawRow, ReportDataset, ReportRun } from '../report-types.js';
import { dayIn, momentIn } from './records-sql.js';

/**
 * The rule of the audit list (`AdminAuditService.where`, CR-006) for one opening of `audit.log.view`: ORG sees every row;
 * a subtree / OWN scope sees the rows whose actor, or whose subject user (entity `user`), is in that scope. System rows
 * (no actor, other entities) are ORG-only.
 */
export const auditOpen = (scope: ScopeService, v: Visible, alias: 's'): Prisma.Sql => {
  const r = Prisma.raw(alias);
  return seesAll(v)
    ? Prisma.sql`TRUE`
    : scope.perGrant(
        v,
        (one) => Prisma.sql`(${scope.sql(one, Prisma.sql`${r}."__actor"`)}
          OR (${r}."__subject" IS NOT NULL AND ${scope.sqlText(one, Prisma.sql`${r}."__subject"`)}))`,
      );
};

/**
 * RPT-21 Audit Trail (§4.2, §4.2c): one row per audit entry of the period (organization day of `created_at`), newest
 * first. The audit list decides the rows, not the frame's rule for people: actors can be support staff or the system.
 * `before` / `after` never show exact positions, phone numbers or e-mail addresses (`redactAudit`, P11-C83, §4.1).
 * Result: FAILED for an action that the report's `settings.failedActions` names, else SUCCESS (data, not code).
 */
const auditTrail = (scope: ScopeService): ReportDataset => ({
  key: 'audit.entries',
  subject: 'RECORD',
  open: (run: ReportRun) =>
    Prisma.sql`(${Prisma.join(
      run.open.map((v) => auditOpen(scope, v, 's')),
      ' OR ',
    )})`,
  // `auditOpen`: for every key the actor or the person an entry is about; a customer counts only where it is named
  subjects: (rows) => {
    const ids = (of: (r: RawRow) => unknown) => [...new Set(rows.map((r) => idOf(of(r))).filter((x) => UUID.test(x)))];
    return {
      userIds: [...new Set([...ids((r) => r.values.__actor), ...ids((r) => r.values.__subject)])],
      customerIds: ids((r) => (r.values.object === 'customer' && r.values.object_name ? r.values.object_id : null)),
    };
  },
  customers: (run) => namesCustomers(scope, run),
  // the actor, the action and the object are found by the search, as in the audit list (they have no fixed catalogue)
  search: ['actor', 'action', 'object', 'object_id', 'request_id'],
  columns: ['time', 'actor', 'action', 'object', 'object_id', 'result', 'ip', 'device', 'request_id'],
  lateColumns: ['object_name', 'before', 'after'],
  extra: ['__actor', '__subject'],
  filters: ['result'],
  // the person who acted. Who may be chosen and which entries are open stay as they are: the filter only leaves rows out
  applies: ['EMPLOYEE'],
  source(run: ReportRun) {
    const failed = Array.isArray(run.def.settings.failedActions) ? (run.def.settings.failedActions as string[]) : [];
    const result = codesOf(run, 'result');
    const outcome = Prisma.sql`CASE WHEN a.action = ANY(${failed}::text[]) THEN 'FAILED' ELSE 'SUCCESS' END`;
    return Prisma.sql`
      SELECT a.id::text AS key, ${dayIn(run.c.timezone, Prisma.sql`a.created_at`)} AS day, a.created_at AS time,
             u.full_name AS actor, a.action, a.entity AS object, a.entity_id AS object_id, ${outcome} AS result,
             a.ip, COALESCE(a.device_id::text, a.metadata ->> 'clientDeviceId') AS device, a.request_id,
             a.actor_user_id AS "__actor", CASE WHEN a.entity = 'user' THEN a.entity_id END AS "__subject"
        FROM audit_logs a LEFT JOIN users u ON u.id = a.actor_user_id
       WHERE ${momentIn(run, Prisma.sql`a.created_at`)}
         ${run.filters.userId ? Prisma.sql`AND a.actor_user_id = ${run.filters.userId}::uuid` : Prisma.empty}
         ${result ? Prisma.sql`AND ${outcome} = ANY(${result}::text[])` : Prisma.empty}`;
  },
  async late(run, tx, rows) {
    const keys = new Set(run.columns.map((c) => c.key));
    if (keys.has('before') || keys.has('after')) {
      // read here and not in `source`: what is hidden is never sorted, filtered or searched (P11-C83)
      const ids = rows.map((r) => r.key).filter((x) => UUID.test(x));
      const stored = new Map(
        (
          await tx.auditLog.findMany({ where: { id: { in: ids } }, select: { id: true, before: true, after: true } })
        ).map((x) => [x.id, x]),
      );
      // settings of the policy are rules, never places: shown, as in the audit list (P11-B175)
      const settings = new Set((await tx.policyField.findMany({ select: { path: true } })).map((f) => f.path));
      const shown = (v: Prisma.JsonValue | undefined) =>
        v === null || v === undefined ? null : JSON.stringify(redactAudit(v, { contact: true, settings }));
      for (const r of rows) {
        r.values.before = shown(stored.get(r.key)?.before);
        r.values.after = shown(stored.get(r.key)?.after);
      }
    }
    if (keys.has('object_name')) await names(scope, run, tx, rows);
  },
});

/** The id of the object of an entry, as text */
const idOf = (v: unknown): string => (typeof v === 'string' ? v : '');
/** Strict: the id of a record, nothing else reaches the query */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * The name of the person or customer an entry is about (M2 of the review): a person only inside the caller's own
 * openings of the report; a customer only with the module of customers, `customer.record.view` and the customers that
 * scope opens. Otherwise the name stays empty and the id is all there is; other objects show only their id.
 */
async function names(scope: ScopeService, run: ReportRun, tx: Tx, rows: RawRow[]): Promise<void> {
  const ids = (entity: string) => [
    ...new Set(
      rows
        .filter((r) => r.values.object === entity)
        .map((r) => idOf(r.values.object_id))
        .filter((x) => UUID.test(x)),
    ),
  ];
  const people = ids('user');
  const shops = ids('customer');
  const anyOf = (parts: Prisma.Sql[]) => (parts.length ? Prisma.join(parts, ' OR ') : Prisma.sql`FALSE`);
  const users = people.length
    ? await tx.$queryRaw<{ id: string; name: string }[]>`
        SELECT u.id::text AS id, u.full_name AS name FROM users u
         WHERE u.id = ANY(${people}::uuid[])
           AND (${anyOf(run.open.map((v) => (seesAll(v) ? Prisma.sql`TRUE` : scope.sql(v, Prisma.sql`u.id`))))})`
    : [];
  const see = shops.length ? namesCustomers(scope, run) : null;
  const customers = see
    ? await tx.$queryRaw<{ id: string; name: string }[]>`
        SELECT c.id::text AS id, c.name FROM customers c
         WHERE c.id = ANY(${shops}::uuid[]) AND c.deleted_at IS NULL AND ${scope.customerSql(see, 'c')}`
    : [];
  const name = {
    user: new Map(users.map((x) => [x.id, x.name])),
    customer: new Map(customers.map((x) => [x.id, x.name])),
  };
  for (const r of rows) {
    const of = r.values.object === 'user' ? name.user : r.values.object === 'customer' ? name.customer : null;
    r.values.object_name = of?.get(idOf(r.values.object_id)) ?? null;
  }
}
const CUSTOMER_VIEW = 'customer.record.view';
/** The customers that may be named: in a file also within the scope of every export key (§6.1, review of c47bf95) */
function namesCustomers(scope: ScopeService, run: ReportRun): Visible | null {
  const v = run.c.viewer;
  if (!v.modules.has('customers') || !v.permissions.has(CUSTOMER_VIEW)) return null;
  return scope.visible(run.c.auth, [CUSTOMER_VIEW, ...run.fileKeys]);
}

@Injectable()
export class AuditReports implements OnModuleInit {
  constructor(
    private readonly datasets: ReportDatasets,
    private readonly scope: ScopeService,
  ) {}

  onModuleInit(): void {
    this.datasets.register(auditTrail(this.scope));
  }
}
