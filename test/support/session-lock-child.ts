/**
 * A process of its own for test/integration/session-lock.int-spec.ts: the database closes the connection that holds
 * the session lock while a job works. Prints what happened as JSON; a process that dies prints nothing.
 *   node --import tsx test/support/session-lock-child.ts <tenantId> control|idle|before-write|before-commit
 */
import 'dotenv/config';
import pg from 'pg';
import { loadConfig } from '../../src/config/config.schema.js';
import { PrismaService } from '../../src/prisma/prisma.service.js';

const [tenantId, when] = process.argv.slice(2) as [string, string];
const key = `child:${tenantId}:${when}`;
const prisma = new PrismaService(loadConfig());
const admin = new pg.Client({ connectionString: process.env.MIGRATION_DATABASE_URL });
await admin.connect();
const closeLockConnection = async () => {
  const r = await admin.query(
    `SELECT pg_terminate_backend(l.pid) FROM pg_locks l
      WHERE l.locktype = 'advisory' AND l.granted AND l.database = (SELECT oid FROM pg_database WHERE datname = current_database())
        AND l.objid = (hashtext($1)::bigint & 4294967295)::oid`,
    [key],
  );
  return r.rowCount;
};
const write = (after?: () => Promise<unknown>) =>
  prisma.withTenant(tenantId, async (tx) => {
    await tx.user.updateMany({ data: { language: 'xx' } });
    await after?.();
  });

let closed: number | null = null;
const out = await prisma
  .withSessionLock(key, async () => {
    if (when === 'control') {
      await write();
      return 'committed';
    }
    if (when === 'before-commit') {
      await write(async () => (closed = await closeLockConnection()));
      return 'committed';
    }
    closed = await closeLockConnection();
    await new Promise((r) => setTimeout(r, 300));
    if (when === 'idle') return 'finished';
    // a step whose failure the job only counts, as the maintenance jobs do
    await write().catch(() => undefined);
    return 'swallowed';
  })
  .then(
    (r) => (r.locked ? r.value : 'not locked'),
    (e: Error) => e.constructor.name,
  );
const again = await prisma.withSessionLock(key, async () => {
  await prisma.withTenant(tenantId, (tx) => tx.user.count());
  return 'ok';
});
const [row] = await prisma.withTenant(
  tenantId,
  (tx) => tx.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS n FROM users WHERE language = 'xx'`,
);
await prisma.withTenant(tenantId, (tx) => tx.user.updateMany({ data: { language: null } }));
process.stdout.write(`${JSON.stringify({ closed, out, again: again.locked && again.value, written: row?.n })}\n`);
await admin.end();
await prisma.onModuleDestroy();
