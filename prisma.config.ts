import 'dotenv/config';
import { defineConfig } from 'prisma/config';

/**
 * Prisma CLI config. Migrations and seed run as the schema OWNER (MIGRATION_DATABASE_URL);
 * the API itself connects as the restricted `beatplan_app` role member (DATABASE_URL) so RLS applies.
 */
export default defineConfig({
  schema: 'prisma/schema.prisma',
  migrations: {
    path: 'prisma/migrations',
    seed: 'tsx prisma/seed.ts',
  },
  datasource: {
    url: process.env.MIGRATION_DATABASE_URL ?? process.env.DATABASE_URL ?? '',
  },
});
