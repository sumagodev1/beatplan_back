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
    await client.query(`CREATE ROLE ${roleName} LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE PASSWORD ${quotedPw}`);
  } else {
    await client.query(`ALTER ROLE ${roleName} LOGIN NOSUPERUSER NOBYPASSRLS PASSWORD ${quotedPw}`);
  }
  await client.query(`GRANT beatplan_app TO ${roleName}`);
  console.log(`[db-roles] role "${roleName}" ready (member of beatplan_app, RLS enforced)`);
} finally {
  await client.end();
}
