import type { Harness } from './harness.js';

/**
 * Waits until every transaction that is open now has ended. A pull shows only what is older than all open
 * transactions of the server, and the test files that run at the same time have their own; the phone would get the row
 * with its next pull.
 */
export async function settled(h: Harness): Promise<void> {
  const [now] = await h.owner.$queryRaw<{ xid: bigint }[]>`SELECT pg_current_xact_id()::text::bigint AS xid`;
  for (let i = 0; i < 400; i++) {
    const [r] = await h.owner.$queryRaw<{ done: boolean }[]>`
      SELECT pg_snapshot_xmin(pg_current_snapshot())::text::bigint > ${now!.xid}::bigint AS done`;
    if (r!.done) return;
    await new Promise((ok) => setTimeout(ok, 25));
  }
  throw new Error('another transaction stays open');
}
