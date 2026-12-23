import { defineConfig } from 'vitest/config';

/** Unit tests: no database, no network. */
export default defineConfig({
  resolve: { tsconfigPaths: true },
  test: {
    globals: true,
    // NODE_ENV=test whatever the shell has (a sourced dev .env sets development): test-only code paths such as the
    // parse worker's `sleep` job answer INVALID_OP outside test, which made the deadline test fail in such shells
    env: { LOG_LEVEL: 'silent', NODE_ENV: 'test' },
    // night run: BP_CLOCK=00:30 / 23:30 moves the clock (no-op otherwise)
    setupFiles: ['test/support/night-clock.ts'],
    root: './',
    include: ['src/**/*.spec.ts', 'packages/**/*.spec.ts'],
    coverage: { provider: 'v8', include: ['src/**/*.ts'], exclude: ['src/generated/**', 'src/**/*.spec.ts'] },
  },
});
