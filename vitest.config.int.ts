import { defineConfig } from 'vitest/config';

/** Integration tests against a real PostgreSQL (TEST_DATABASE_URL). Skipped with a clear message if unreachable. */
export default defineConfig({
  resolve: { tsconfigPaths: true },
  test: {
    globals: true,
    env: { LOG_LEVEL: process.env.TEST_LOG_LEVEL ?? 'silent' },
    root: './',
    include: ['test/integration/**/*.int-spec.ts'],
    globalSetup: ['./test/support/global-setup.ts'],
    fileParallelism: false,
    testTimeout: 30_000,
    hookTimeout: 120_000,
  },
});
