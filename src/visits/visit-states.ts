import { WorkflowDefinition } from '../contracts/bootstrap.js';
import { Prisma } from '../generated/prisma/client.js';
import type { Tx } from '../prisma/prisma.service.js';

export type VisitState = WorkflowDefinition['states'][number];

/**
 * The visit is in a state of this category, in the version of the workflow it runs in. The states are read once per
 * statement, not once per visit; a version or a code nobody knows is in no category.
 */
export const visitInCategory = (visit: Prisma.Sql, category: string): Prisma.Sql =>
  Prisma.sql`(${visit}.workflow_version, ${visit}.status) IN (
    SELECT wd.version, s ->> 'code' FROM workflow_definitions wd, jsonb_array_elements(wd.definition -> 'states') s
     WHERE wd.key = 'visit' AND s ->> 'category' = ${category} AND s ->> 'code' IS NOT NULL)`;

/** The workflow version each of these visits runs in and what its state means there (as `visitInCategory`). */
export async function visitMeanings(
  tx: Tx,
  ids: string[],
): Promise<Map<string, { version: number; category?: VisitState['category'] }>> {
  const rows = await tx.$queryRaw<{ id: string; version: number; category: VisitState['category'] | null }[]>`
    SELECT v.id::text, v.workflow_version AS version, st.category
      FROM visits v
      LEFT JOIN (SELECT wd.version, s ->> 'code' AS code, min(s ->> 'category') AS category
                   FROM workflow_definitions wd, jsonb_array_elements(wd.definition -> 'states') s
                  WHERE wd.key = 'visit' GROUP BY 1, 2) st ON st.version = v.workflow_version AND st.code = v.status
     WHERE v.id = ANY(${ids}::uuid[])`;
  return new Map(rows.map((r) => [r.id, { version: r.version, category: r.category ?? undefined }]));
}

/** Most versions that the phone gets only for the names of their states (a definition has up to 50 states) */
const VERSIONS_FOR_NAMES = 10;

/**
 * The older versions a phone needs, newest first: those the person's own unfinished visits still run in, and of every
 * state that the newest version does not know the last version that has it. The phone looks up the name of a visit of
 * somebody else (a team member's day, a customer's activity) by its code, in this order (P11-B221). Which visits the
 * person may see does not matter: the names are settings of the organization, and no visit is read for them.
 */
export async function olderVisitWorkflows(tx: Tx, userId: string, newest: number): Promise<Version[]> {
  const needed = await tx.$queryRaw<{ version: number }[]>`
    SELECT v.workflow_version AS version FROM visits v
     WHERE v.user_id = ${userId}::uuid AND v.deleted_at IS NULL AND v.workflow_version <> ${newest}
       AND (${visitInCategory(Prisma.sql`v`, 'OPEN')} OR ${visitInCategory(Prisma.sql`v`, 'IN_PROGRESS')})
    UNION
    (SELECT DISTINCT max(wd.version) FROM workflow_definitions wd, jsonb_array_elements(wd.definition -> 'states') s
      WHERE wd.key = 'visit' GROUP BY s ->> 'code' HAVING NOT bool_or(wd.version = ${newest})
      ORDER BY 1 DESC LIMIT ${VERSIONS_FOR_NAMES})
     ORDER BY 1 DESC`;
  if (!needed.length) return [];
  const { all } = await visitWorkflows(
    tx,
    needed.map((n) => n.version),
  );
  return [...all.values()];
}

type Version = { version: number; definition: WorkflowDefinition };
type VisitTransition = WorkflowDefinition['transitions'][number];
/** The workflow version a visit runs in, and the one published last. */
export type VisitWorkflows = { own: Version; newest: Version };

/**
 * The transition an action makes on a visit in this state (build guide, decision 34: work under way stays on the old
 * version). The visit's own version decides. Only when it has no such action there, the newest one does (a phone knows
 * only that one): the same action from the same state, or from the states of the same category when all of them do the
 * same. The visit then runs in that version. Null = neither fits, or more than one could be meant.
 */
export function visitTransition(
  w: VisitWorkflows,
  status: string,
  action: string,
): (Version & { transition: VisitTransition }) | null {
  const mine = w.own.definition.transitions.find((t) => t.from === status && t.action === action);
  if (mine) return { ...w.own, transition: mine };
  if (w.own.version === w.newest.version) return null;
  const { states, transitions } = w.newest.definition;
  const category = w.own.definition.states.find((s) => s.code === status)?.category;
  const from = (t: VisitTransition) => states.find((s) => s.code === t.from);
  const fits = transitions.filter((t) => t.action === action && (!category || from(t)?.category === category));
  const same = fits.find((t) => t.from === status);
  if (same) return { ...w.newest, transition: same };
  const effect = (t: VisitTransition) => JSON.stringify({ ...t, from: 0, labels: 0, onExit: from(t)?.onExit });
  if (!category || new Set(fits.map(effect)).size !== 1) return null;
  return { ...w.newest, transition: fits[0]! };
}

/** Every version of the visit workflow (or `only` these), by its number, newest first, and the one published last. */
export async function visitWorkflows(
  tx: Tx,
  only?: number[],
): Promise<{ all: Map<number, Version>; newest: Version | null }> {
  const rows = await tx.workflowDefinition.findMany({
    where: { key: 'visit', ...(only ? { version: { in: only } } : {}) },
    select: { version: true, definition: true, isPublished: true },
    orderBy: { version: 'desc' },
  });
  const all = new Map(
    rows.flatMap((r) => {
      const d = WorkflowDefinition.safeParse(r.definition);
      return d.success ? [[r.version, { version: r.version, definition: d.data }] as const] : [];
    }),
  );
  return { all, newest: all.get(rows.find((r) => r.isPublished)?.version ?? -1) ?? null };
}

/** Both workflows of one visit; a visit whose version is gone or cannot be read runs in the newest one. */
export async function workflowsOfVisit(tx: Tx, visitId: string, newest: Version): Promise<VisitWorkflows> {
  const v = await tx.visit.findUnique({ where: { id: visitId }, select: { workflowVersion: true } });
  if (!v || v.workflowVersion === newest.version) return { own: newest, newest };
  const row = await tx.workflowDefinition.findFirst({ where: { key: 'visit', version: v.workflowVersion } });
  const d = WorkflowDefinition.safeParse(row?.definition);
  return { own: d.success ? { version: v.workflowVersion, definition: d.data } : newest, newest };
}

/**
 * Visits not checked in yet end through the workflow action `cancel` (`visitTransition`); a state without that action
 * stays. `which`: condition on `v`. Returns how many ended.
 */
export async function cancelOpenVisits(
  tx: Tx,
  which: Prisma.Sql,
  actorId: string | null,
  note: string,
): Promise<number> {
  const visits = await tx.$queryRaw<{ id: string; version: number; status: string }[]>`
    SELECT v.id::text, v.workflow_version AS version, v.status FROM visits v
     WHERE v.check_in_at IS NULL AND v.deleted_at IS NULL AND ${which} ORDER BY v.id FOR UPDATE OF v`;
  if (!visits.length) return 0;
  const { all, newest } = await visitWorkflows(tx);
  if (!newest) return 0;
  const groups = new Map<string, typeof visits>();
  for (const v of visits)
    groups.set(`${v.version}:${v.status}`, [...(groups.get(`${v.version}:${v.status}`) ?? []), v]);
  let n = 0;
  for (const group of groups.values()) {
    const { version, status } = group[0]!;
    const to = visitTransition({ own: all.get(version) ?? newest, newest }, status, 'cancel');
    if (!to) continue;
    n += await tx.$executeRaw`
      UPDATE visits SET status = ${to.transition.to}, workflow_version = ${to.version}, notes = COALESCE(notes, ${note}),
             version = version + 1, updated_by = ${actorId}::uuid, updated_at = now()
       WHERE id = ANY(${group.map((v) => v.id)}::uuid[])`;
  }
  return n;
}

/**
 * The state of a visit in the version of the workflow it runs in (P11-C78): an older version can use other codes, or the
 * same code for something else.
 */
export async function visitStates(tx: Tx) {
  const states = new Map<string, VisitState>();
  for (const w of (await visitWorkflows(tx)).all.values())
    for (const x of w.definition.states) states.set(`${w.version}:${x.code}`, x);
  return {
    of: (v: { workflowVersion: number; status: string }): VisitState | undefined =>
      states.get(`${v.workflowVersion}:${v.status}`),
  };
}
