/**
 * Fills the closure history (Phase 11 B2, PHASE11_CONTRACT §13.B2) of every tree that has a pending row in
 * hierarchy_closure_history_fill (written by the migration for the trees that existed before it). Part of
 * `npm run prisma:migrate`, after `prisma migrate deploy`; runs as the owner (MIGRATION_DATABASE_URL).
 *
 * Short transactions: one block of descendant nodes per transaction, under the organization's hierarchy lock (the same
 * advisory lock every structural write takes), with the progress row written in the same transaction. The block size
 * adapts so that a block takes about `targetMs` (default 500 ms): the oldest open write transaction of the server holds
 * back the mobile sync pull of every organization, so no transaction here may stay open for long. Stopped at any
 * point, the next run continues after the last committed block. Idempotent: a finished tree is skipped.
 *
 *   node scripts/closure-history-fill.mjs [--target-ms=500] [--block=200] [--max-blocks=N]   (N: stop after N blocks)
 */
import 'dotenv/config';
import pg from 'pg';
import { pathToFileURL } from 'node:url';

const MIN_BLOCK = 1;
// a block of 1 000 nodes writes about 5 000 closure rows: ~0.3 s on an idle server, ~1 s on a loaded dev Mac
const MAX_BLOCK = 1_000;

/**
 * @param {{ connectionString: string, targetMs?: number, block?: number, maxBlocks?: number,
 *           log?: (line: string) => void }} opts  maxBlocks: stop after that many blocks (tests: a stop mid-way)
 * @returns {Promise<{ trees: number, blocks: number, rows: number, maxBlockMs: number, stopped: boolean }>}
 */
export async function fillClosureHistory(opts) {
  const targetMs = opts.targetMs ?? 500;
  let block = opts.block ?? 200;
  const maxBlocks = opts.maxBlocks ?? Infinity;
  const log = opts.log ?? (() => {});
  const out = { trees: 0, blocks: 0, rows: 0, maxBlockMs: 0, stopped: false };
  const client = new pg.Client({ connectionString: opts.connectionString });
  await client.connect();
  const tx = async (tenantId, fn) => {
    await client.query('BEGIN');
    try {
      await client.query(`SELECT set_config('app.current_tenant_id', $1, true)`, [tenantId]);
      // a safety net: one block never holds a transaction for long, whatever the data
      const r = await fn();
      await client.query('COMMIT');
      return r;
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    }
  };
  try {
    const tenants = (await client.query(`SELECT id::text AS id FROM tenants ORDER BY id`)).rows.map((r) => r.id);
    for (const tenantId of tenants) {
      const trees = await tx(tenantId, async () =>
        (
          await client.query(
            `SELECT tree_key FROM hierarchy_closure_history_fill
              WHERE tenant_id = $1::uuid AND done_at IS NULL ORDER BY tree_key`,
            [tenantId],
          )
        ).rows.map((r) => r.tree_key),
      );
      for (const treeKey of trees) {
        out.trees++;
        for (;;) {
          if (out.blocks >= maxBlocks) {
            out.stopped = true;
            return out;
          }
          // statistics refreshed when they drifted, in a statement of its own (ANALYZE keeps its lock to the end of
          // its transaction; SKIP_LOCKED inside)
          await client.query('SELECT hierarchy_closure_analyze()');
          const t0 = performance.now();
          const step = await tx(tenantId, async () => {
            await client.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [`hierarchy:${tenantId}`]);
            // the limit counts the block's work, not the wait for the hierarchy lock
            await client.query(`SET LOCAL statement_timeout = '60s'`);
            const [p] = (
              await client.query(
                `SELECT next_after::text AS next_after, done_at FROM hierarchy_closure_history_fill
                  WHERE tenant_id = $1::uuid AND tree_key = $2 FOR UPDATE`,
                [tenantId, treeKey],
              )
            ).rows;
            if (!p || p.done_at) return { done: true, rows: 0 };
            const ids = (
              await client.query(
                `SELECT id::text AS id FROM hierarchy_nodes
                  WHERE tenant_id = $1::uuid AND tree_key = $2 AND ($3::uuid IS NULL OR id > $3::uuid)
                  ORDER BY id LIMIT $4`,
                [tenantId, treeKey, p.next_after, block],
              )
            ).rows.map((r) => r.id);
            if (ids.length === 0) {
              await client.query(
                `UPDATE hierarchy_closure_history_fill SET done_at = now() WHERE tenant_id = $1::uuid AND tree_key = $2`,
                [tenantId, treeKey],
              );
              return { done: true, rows: 0 };
            }
            const [{ n }] = (
              await client.query(`SELECT hierarchy_closure_history_rebuild($1, NULL, $2::uuid[]) AS n`, [treeKey, ids])
            ).rows;
            await client.query(
              `UPDATE hierarchy_closure_history_fill
                  SET next_after = $3::uuid, blocks = blocks + 1, rows = rows + $4
                WHERE tenant_id = $1::uuid AND tree_key = $2`,
              [tenantId, treeKey, ids[ids.length - 1], n],
            );
            return { done: false, rows: Number(n), size: ids.length };
          });
          const ms = performance.now() - t0;
          if (step.done) {
            log(`[closure-history-fill] ${tenantId} ${treeKey}: done`);
            break;
          }
          out.blocks++;
          out.rows += step.rows;
          out.maxBlockMs = Math.max(out.maxBlockMs, Math.round(ms));
          // keep a block near the target time: scale by the measured time, at most halve or grow by half per step
          const factor = Math.min(1.5, Math.max(0.5, targetMs / Math.max(ms, 1)));
          if (factor < 1 || step.size === block)
            block = Math.min(MAX_BLOCK, Math.max(MIN_BLOCK, Math.floor(block * factor)));
        }
      }
    }
    // fresh statistics for the planner once rows were written (the migration analyzed the empty table)
    if (out.blocks) await client.query('ANALYZE hierarchy_closure_history');
    return out;
  } finally {
    await client.end();
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const arg = (k) => process.argv.find((a) => a.startsWith(`--${k}=`))?.split('=')[1];
  const connectionString = process.env.MIGRATION_DATABASE_URL;
  if (!connectionString) {
    console.error('[closure-history-fill] MIGRATION_DATABASE_URL is required');
    process.exit(1);
  }
  const r = await fillClosureHistory({
    connectionString,
    targetMs: arg('target-ms') ? Number(arg('target-ms')) : undefined,
    block: arg('block') ? Number(arg('block')) : undefined,
    maxBlocks: arg('max-blocks') ? Number(arg('max-blocks')) : undefined,
    log: (l) => console.log(l),
  });
  console.log(`[closure-history-fill] ${JSON.stringify(r)}`);
}
