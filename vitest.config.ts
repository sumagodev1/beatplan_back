import { defineConfig } from 'vitest/config';

/** Unit tests: no database, no network. */
export default defineConfig({
  resolve: { tsconfigPaths: true },
  test: {
    globals: true,
    env: { LOG_LEVEL: 'silent' },
    root: './',
    include: ["src/**/*.spec.ts", "packages/**/*.spec.ts"],
    coverage: { provider: 'v8', include: ['src/**/*.ts'], exclude: ['src/generated/**', 'src/**/*.spec.ts'] },
  },
});
