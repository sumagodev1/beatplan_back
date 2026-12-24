/**
 * Creates / updates the API login role taken from DATABASE_URL and makes it a member of `beatplan_app`
 * (the NOLOGIN, NOBYPASSRLS role created by the RLS migration). Runs as the owner (MIGRATION_DATABASE_URL).
 * Idempotent. Usage: node scripts/db-roles.mjs   (part of `npm run prisma:migrate`)
 */
import 'dotenv/config';
import pg from 'pg';

const appUrl = process.env.DATABASE_URL;
const ownerUrl = process.env.MIGRATION_DATABASE_URL;
if (!appUrl || !ownerUrl) {
  console.error('[db-roles] DATABASE_URL and MIGRATION_DATABASE_URL are required');
  process.exit(1);
}
const u = new URL(appUrl);
const roleName = decodeURIComponent(u.username);
const password = decodeURIComponent(u.password);
if (!/^[a-z_][a-z0-9_]*$/.test(roleName)) throw new Error('unsafe role name');

const client = new pg.Client({ connectionString: ownerUrl });
await client.connect();
try {
  const exists = await client.query('SELECT 1 FROM pg_roles WHERE rolname = $1', [roleName]);
  const quotedPw = (await client.query('SELECT quote_literal($1) AS q', [password])).rows[0].q;
  if (exists.rowCount === 0) {
    await client.query(
      `CREATE ROLE ${roleName} LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE PASSWORD ${quotedPw}`,
    );
  } else {
    await client.query(`ALTER ROLE ${roleName} LOGIN NOSUPERUSER NOBYPASSRLS PASSWORD ${quotedPw}`);
  }
  await client.query(`GRANT beatplan_app TO ${roleName}`);
  // A session of the API that stays idle inside an open transaction is ended: the oldest open write transaction of
  // the server holds back the mobile sync pull of every organization (PHASE11_CONTRACT §13.B2). Active statements are
  // not affected. DB_API_IDLE_IN_TX_TIMEOUT overrides (a PostgreSQL interval such as 60s; 0 turns it off).
  const idle = process.env.DB_API_IDLE_IN_TX_TIMEOUT ?? '60s';
  if (!/^\d+(ms|s|min)?$/.test(idle)) throw new Error('DB_API_IDLE_IN_TX_TIMEOUT: a number with ms, s or min');
  await client.query(`ALTER ROLE ${roleName} SET idle_in_transaction_session_timeout = '${idle}'`);
  console.log(
    `[db-roles] role "${roleName}" ready (member of beatplan_app, RLS enforced, idle in transaction ends after ${idle})`,
  );
} finally {
  await client.end();
}
