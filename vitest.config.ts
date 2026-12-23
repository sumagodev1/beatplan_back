import { defineConfig } from 'vitest/config';

/** Unit tests: no database, no network. */
export default defineConfig({
  resolve: { tsconfigPaths: true },
  test: {
    globals: true,
    env: { LOG_LEVEL: 'silent' },
    // night run: BP_CLOCK=00:30 / 23:30 moves the clock (no-op otherwise)
    setupFiles: ['test/support/night-clock.ts'],
    root: './',
    include: ['src/**/*.spec.ts', 'packages/**/*.spec.ts'],
    coverage: { provider: 'v8', include: ['src/**/*.ts'], exclude: ['src/generated/**', 'src/**/*.spec.ts'] },
  },
});
