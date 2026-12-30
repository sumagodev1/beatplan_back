import { Prisma } from '../../../generated/prisma/client.js';
import type { DatasetDef, FieldDef, SourceContext } from '../builder-types.js';
import { expr, L } from './fields.js';

/**
 * §5.5 Ageing of records with a workflow: whole organization days since the last change of state (the last row of
 * `workflow_transitions_log` that set a state, P11-B153), else since the record was made; and the age group of the
 * organization's master list `ageing_bucket` (`metadata.fromDays` / `toDays`, toDays null = open).
 */
function days(entityKey: string) {
  return (s: Prisma.Sql, ctx: SourceContext): Prisma.Sql => Prisma.sql`(${ctx.today}::date - (COALESCE(
      (SELECT max(w.created_at) FROM workflow_transitions_log w
        WHERE w.tenant_id = ${ctx.tenantId}::uuid AND w.entity_key = ${entityKey} AND w.record_id = ${s}.__id
          AND w.to_state IS NOT NULL AND w.outcome IN ('APPLIED', 'APPROVED')),
      ${s}.__created) AT TIME ZONE ${ctx.timezone})::date)`;
}

const number = (key: string) =>
  Prisma.sql`CASE WHEN jsonb_typeof(v.metadata -> ${key}) = 'number' THEN (v.metadata ->> ${key})::numeric END`;

export function ageingFields(d: DatasetDef): FieldDef[] {
  if (!d.workflow) return [];
  const age = days(d.workflow.entityKey);
  return [
    expr('days_in_state', L('Days in this state', 'इस स्थिति में दिन', 'या स्थितीतील दिवस'), 'number', age, 'NONE', {
      whole: true,
    }),
    expr(
      'ageing_bucket',
      L('Age group', 'आयु वर्ग', 'कालावधी गट'),
      'master',
      (s, ctx) => Prisma.sql`(SELECT v.code FROM master_values v JOIN master_lists l ON l.id = v.list_id
          WHERE l.key = 'ageing_bucket' AND l.deleted_at IS NULL AND v.deleted_at IS NULL AND v.active
            AND ${number('fromDays')} <= ${age(s, ctx)}
            AND (${number('toDays')} IS NULL OR ${number('toDays')} >= ${age(s, ctx)})
          ORDER BY v.sort_order, v.code LIMIT 1)`,
      'NONE',
      { list: 'ageing_bucket' },
    ),
  ];
}
