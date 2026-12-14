/**
 * Local PostgreSQL 16 WITHOUT Docker (development / CI fallback only).
 * Uses the `embedded-postgres` dev dependency, which ships PostgreSQL binaries inside node_modules.
 * Prefer `docker compose up -d` when Docker is available (it also gives PostGIS, Redis, MinIO, Mailpit).
 *
 *   npm run db:embedded        # starts on DEV_DB_PORT (default 5432), Ctrl+C to stop
 *
 * Data lives in ./.local/pgdata (git-ignored). Superuser: postgres / postgres (local only).
 */
import EmbeddedPostgres from 'embedded-postgres';
import { mkdirSync } from 'node:fs';
import { existsSync } from 'node:fs';
import path from 'node:path';

const port = Number(process.env.DEV_DB_PORT ?? 5432);
const dataDir = path.resolve(import.meta.dirname, '..', '.local', 'pgdata');
const fresh = !existsSync(path.join(dataDir, 'PG_VERSION'));
mkdirSync(path.dirname(dataDir), { recursive: true });

const pg = new EmbeddedPostgres({
  databaseDir: dataDir,
  user: 'postgres',
  password: 'postgres',
  port,
  persistent: true,
  onLog: () => {},
});

if (fresh) await pg.initialise();
await pg.start();
for (const db of ['beatplan', 'beatplan_test']) {
  try {
    await pg.createDatabase(db);
  } catch {
    /* already exists */
  }
}
console.log(`[dev-db] PostgreSQL 16 listening on 127.0.0.1:${port} (databases: beatplan, beatplan_test)`);

const stop = async () => {
  await pg.stop();
  process.exit(0);
};
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
setInterval(() => {}, 1 << 30);
