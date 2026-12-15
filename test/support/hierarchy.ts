import { randomUUID } from 'node:crypto';
import type { Harness } from './harness.js';

const api = '/api/v1';

/** Node of the user's primary assignment valid now in `tree` (owner connection, bypasses RLS). */
export async function nodeOf(h: Harness, userId: string, tree = 'ORG_REPORTING'): Promise<string | null> {
  const rows = await h.owner.$queryRaw<{ node_id: string }[]>`
    SELECT node_id::text FROM node_user_assignments
     WHERE user_id = ${userId}::uuid AND tree_key = ${tree} AND is_primary
       AND effective_from <= CURRENT_DATE + 1 AND (effective_to IS NULL OR effective_to >= effective_from)
       AND (effective_to IS NULL OR effective_to >= CURRENT_DATE - 1)
     ORDER BY effective_from DESC LIMIT 1`;
  return rows[0]?.node_id ?? null;
}

/**
 * Puts `userId` on `nodeId` from today through the API (transfer when already placed in that tree, else a new
 * primary assignment). Returns the response.
 */
export async function placeOn(
  h: Harness,
  headers: Record<string, string>,
  userId: string,
  nodeId: string,
  opts: { tree?: string; reason?: string; expect?: number } = {},
) {
  const tree = opts.tree ?? 'ORG_REPORTING';
  const placed = await nodeOf(h, userId, tree);
  const req = placed
    ? h
        .http()
        .post(`${api}/admin/hierarchy/users/${userId}/transfer`)
        .set({ ...headers, 'Idempotency-Key': randomUUID() })
        .send({ treeKey: tree, toNodeId: nodeId, reason: opts.reason ?? 'test move' })
    : h
        .http()
        .post(`${api}/admin/hierarchy/assignments`)
        .set({ ...headers, 'Idempotency-Key': randomUUID() })
        .send({ nodeId, userId, reason: opts.reason ?? 'test placement' });
  return req.expect(opts.expect ?? 200);
}

/**
 * Phase 4 "reportsToUserId = manager" on the tree: the person joins the node directly below the manager's node that
 * the seeded field user sits on when there is one (a peer of the team), else a new child node of the manager's node.
 */
export async function placeUnder(
  h: Harness,
  headers: Record<string, string>,
  userId: string,
  managerUserId: string,
  opts: { tree?: string; reason?: string } = {},
) {
  const tree = opts.tree ?? 'ORG_REPORTING';
  const managerNode = await nodeOf(h, managerUserId, tree);
  if (!managerNode) throw new Error('manager is not placed');
  const child = await h
    .http()
    .post(`${api}/admin/hierarchy/nodes`)
    .set({ ...headers, 'Idempotency-Key': randomUUID() })
    .send({ treeKey: tree, parentId: managerNode, code: `N-${randomUUID().slice(0, 8)}`, name: 'Team', reason: 'test' })
    .expect(200);
  await placeOn(h, headers, userId, child.body.data.id as string, opts);
  return child.body.data.id as string;
}

/** Creates one node per live level of `tree` (top → bottom chain) through the API; returns their ids, top first. */
export async function buildChain(h: Harness, headers: Record<string, string>, tree = 'ORG_REPORTING', depth?: number) {
  const levels = (await h.http().get(`${api}/admin/hierarchy/trees/${tree}/levels`).set(headers).expect(200)).body
    .data as { id: string }[];
  const ids: string[] = [];
  for (const [i, l] of levels.slice(0, depth ?? levels.length).entries()) {
    const r = await h
      .http()
      .post(`${api}/admin/hierarchy/nodes`)
      .set({ ...headers, 'Idempotency-Key': randomUUID() })
      .send({
        treeKey: tree,
        parentId: ids[i - 1] ?? null,
        levelId: l.id,
        code: `C${i + 1}-${randomUUID().slice(0, 6)}`,
        name: `Chain ${i + 1}`,
        reason: 'test chain',
      })
      .expect(200);
    ids.push(r.body.data.id as string);
  }
  return ids;
}
