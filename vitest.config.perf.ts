import { defineConfig } from 'vitest/config';

/** Stress tests (`npm run test:perf`): large data sets against a real database; prints the measured times. */
export default defineConfig({
  resolve: { tsconfigPaths: true },
  test: {
    globals: true,
    env: { LOG_LEVEL: 'silent' },
    root: './',
    include: ['test/perf/**/*.perf-spec.ts'],
    globalSetup: ['./test/support/global-setup.ts'],
    fileParallelism: false,
    testTimeout: 600_000,
    hookTimeout: 120_000,
  },
});
