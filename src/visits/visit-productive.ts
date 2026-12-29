import { loadPublishedWorkflow } from '../mobile/workflow.js';
import type { PolicyService } from '../policy/policy.service.js';
import type { Tx } from '../prisma/prisma.service.js';
import { type VisitPolicy, visitPolicyOf } from './visit-rules.js';

type Rule = VisitPolicy['productiveRule'];

/**
 * The productive rule (policy `visit.productiveRule`, PHASE11_CONTRACT §8.1) on what is known of a visit: an outcome
 * whose master value says productive, a form submitted with the completion, a linked task in a DONE-category state of
 * the published task workflow. One function for the completion, the one-time filling (B3d) and a task that closes.
 */
export function productiveBy(rule: Rule, f: { outcome: boolean; form: boolean; task: boolean }): boolean {
  if (f.outcome) return true;
  if ((rule === 'OUTCOME_OR_FORM' || rule === 'OUTCOME_OR_FORM_OR_TASK') && f.form) return true;
  return (rule === 'OUTCOME_OR_TASK' || rule === 'OUTCOME_OR_FORM_OR_TASK') && f.task;
}

/** Codes of the active `visit_outcome` values marked productive (as the completion reads them). */
export async function productiveOutcomeCodes(tx: Tx): Promise<Set<string>> {
  const rows = await tx.$queryRaw<{ code: string }[]>`
    SELECT mv.code FROM master_values mv JOIN master_lists ml ON ml.id = mv.list_id
     WHERE ml.key = 'visit_outcome' AND mv.active AND (mv.metadata -> 'productive') = 'true'::jsonb`;
  return new Set(rows.map((r) => r.code));
}

/** States of the DONE category of the published task workflow (empty without one). */
export async function doneTaskStates(tx: Tx): Promise<string[]> {
  const wf = await loadPublishedWorkflow(tx, 'task');
  return (wf?.definition.states ?? []).filter((st) => st.category === 'DONE').map((st) => st.code);
}

type VisitInput = { id: string; user_id: string; outcome: string | null; form: boolean; productive: boolean };

/**
 * `visits.productive` decided again for completed visits, set-based (one statement per source), with the policy that
 * applies to each person now. Returns the visits whose value changed. `bump`: the change is new for the phones too
 * (version + updated_at, so the next pull carries it); the one-time filling of old rows does not bump.
 */
export async function recheckProductive(
  tx: Tx,
  policy: PolicyService,
  tenantId: string,
  visitIds: string[],
  o: { bump: boolean },
): Promise<string[]> {
  if (!visitIds.length) return [];
  const visits = await tx.$queryRaw<VisitInput[]>`
    SELECT v.id::text, v.user_id::text, v.outcome, v.form_submission_id IS NOT NULL AS form, v.productive
      FROM visits v WHERE v.id = ANY(${visitIds}::uuid[]) AND v.completed_at IS NOT NULL AND v.deleted_at IS NULL`;
  if (!visits.length) return [];
  const ids = visits.map((v) => v.id);
  const outcomes = await tx.$queryRaw<{ visit_id: string; code: string }[]>`
    SELECT o.visit_id::text, o.code FROM visit_outcomes o WHERE o.visit_id = ANY(${ids}::uuid[])`;
  const good = await productiveOutcomeCodes(tx);
  const done = await doneTaskStates(tx);
  const withTask = new Set(
    done.length
      ? (
          await tx.$queryRaw<{ visit_id: string }[]>`
            SELECT DISTINCT t.visit_id::text FROM tasks t
             WHERE t.visit_id = ANY(${ids}::uuid[]) AND t.deleted_at IS NULL AND t.status = ANY(${done}::text[])`
        ).map((r) => r.visit_id)
      : [],
  );
  const codes = new Map<string, string[]>();
  for (const o of outcomes) codes.set(o.visit_id, [...(codes.get(o.visit_id) ?? []), o.code]);
  const rules = new Map<string, Rule>();
  for (const [userId, r] of await policy.effectiveForMany(tx, tenantId, [...new Set(visits.map((v) => v.user_id))]))
    rules.set(userId, visitPolicyOf(r.effective).productiveRule);
  const changed: { id: string; p: boolean }[] = [];
  for (const v of visits) {
    const all = [...(codes.get(v.id) ?? []), ...(v.outcome ? [v.outcome] : [])];
    const p = productiveBy(rules.get(v.user_id) ?? visitPolicyOf({}).productiveRule, {
      outcome: all.some((c) => good.has(c)),
      form: v.form,
      task: withTask.has(v.id),
    });
    if (p !== v.productive) changed.push({ id: v.id, p });
  }
  if (!changed.length) return [];
  const cid = changed.map((c) => c.id);
  const cp = changed.map((c) => c.p);
  if (o.bump)
    await tx.$executeRaw`
      UPDATE visits v SET productive = x.p, version = v.version + 1, updated_at = clock_timestamp()
        FROM unnest(${cid}::uuid[], ${cp}::boolean[]) AS x(id, p) WHERE v.id = x.id`;
  else
    await tx.$executeRaw`
      UPDATE visits v SET productive = x.p FROM unnest(${cid}::uuid[], ${cp}::boolean[]) AS x(id, p) WHERE v.id = x.id`;
  return cid;
}
