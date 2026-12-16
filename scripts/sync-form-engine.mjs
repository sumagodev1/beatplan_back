/**
 * Copies the shared form / condition engine (packages/form-engine/src/index.ts, PHASE6_CONTRACT §0) verbatim into the
 * backend source tree (src/form-engine/index.ts) — the same way beatplan_front / beatplan_mobileapp vendor it through
 * `npm run gen:api`. A unit test fails when the copy is stale. Usage: npm run gen:engine
 */
import { copyFileSync } from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
copyFileSync(
  path.join(root, 'packages/form-engine/src/index.ts'),
  path.join(root, 'src/form-engine/index.ts'),
);
console.log('[gen:engine] src/form-engine/index.ts updated from packages/form-engine');
