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

/** The rule lets a finished task make a visit productive. */
export const taskCounts = (rule: Rule): boolean => productiveBy(rule, { outcome: false, form: false, task: true });

/** A stored rule from `visits.productive_rule`, or null when it is not one of the rules. */
const ruleOf = (v: string | null): Rule | null =>
  v === 'OUTCOME' || v === 'OUTCOME_OR_FORM' || v === 'OUTCOME_OR_TASK' || v === 'OUTCOME_OR_FORM_OR_TASK' ? v : null;

type VisitInput = {
  id: string;
  user_id: string;
  outcome: string | null;
  form: boolean;
  productive: boolean;
  base: boolean | null;
  rule: string | null;
};

/**
 * `visits.productive` of completed visits after a linked task entered or left a DONE state, and the one-time filling
 * (B3d), set-based (one statement per source). Only the part of the task is decided now (B3d review, P11-B76): the part
 * of the outcome and the form, and the rule, stay as the completion decided them (`productive_base`,
 * `productive_rule`), so master data or a policy changed later never changes an old visit. A visit from before these
 * columns gets them once, here, from the data and the policy of this moment, and keeps them. Returns the visits whose
 * value changed. `bump`: the change is new for the phones too (version + updated_at, so the next pull carries it); the
 * one-time filling of old rows does not bump.
 */
export async function recheckProductive(
  tx: Tx,
  policy: PolicyService,
  tenantId: string,
  visitIds: string[],
  o: { bump: boolean },
): Promise<string[]> {
  if (!visitIds.length) return [];
  // B3d code review S1: the visits under a row lock first, in id order (no deadlock between two callers), so a completion
  // that runs at the same moment is either seen whole or reads this task change itself; completed_at and the tasks are
  // read afterwards, in statements of their own (READ COMMITTED: each sees what committed before it began)
  await tx.$queryRaw`SELECT 1 FROM visits WHERE id = ANY(${visitIds}::uuid[]) ORDER BY id FOR UPDATE`;
  const visits = await tx.$queryRaw<VisitInput[]>`
    SELECT v.id::text, v.user_id::text, v.outcome, v.form_submission_id IS NOT NULL AS form, v.productive,
           v.productive_base AS base, v.productive_rule AS rule
      FROM visits v WHERE v.id = ANY(${visitIds}::uuid[]) AND v.completed_at IS NOT NULL AND v.deleted_at IS NULL`;
  if (!visits.length) return [];
  const ids = visits.map((v) => v.id);
  // visits from before the columns: their outcome-and-form part and rule, decided once now
  const open = visits.filter((v) => v.base === null || ruleOf(v.rule) === null);
  if (open.length) {
    const outcomes = await tx.$queryRaw<{ visit_id: string; code: string }[]>`
      SELECT o.visit_id::text, o.code FROM visit_outcomes o WHERE o.visit_id = ANY(${open.map((v) => v.id)}::uuid[])`;
    const good = await productiveOutcomeCodes(tx);
    const codes = new Map<string, string[]>();
    for (const x of outcomes) codes.set(x.visit_id, [...(codes.get(x.visit_id) ?? []), x.code]);
    const rules = new Map<string, Rule>();
    for (const [userId, r] of await policy.effectiveForMany(tx, tenantId, [...new Set(open.map((v) => v.user_id))]))
      rules.set(userId, visitPolicyOf(r.effective).productiveRule);
    for (const v of open) {
      const all = [...(codes.get(v.id) ?? []), ...(v.outcome ? [v.outcome] : [])];
      const rule = rules.get(v.user_id) ?? visitPolicyOf({}).productiveRule;
      v.rule = rule;
      v.base = productiveBy(rule, { outcome: all.some((c) => good.has(c)), form: v.form, task: false });
    }
    await tx.$executeRaw`
      UPDATE visits v SET productive_base = x.b, productive_rule = x.r
        FROM unnest(${open.map((v) => v.id)}::uuid[], ${open.map((v) => v.base)}::boolean[], ${open.map((v) => v.rule)}::text[])
             AS x(id, b, r)
       WHERE v.id = x.id`;
  }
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
  const changed: { id: string; p: boolean }[] = [];
  for (const v of visits) {
    const rule = ruleOf(v.rule) ?? visitPolicyOf({}).productiveRule;
    const p = v.base === true || (taskCounts(rule) && withTask.has(v.id));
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
