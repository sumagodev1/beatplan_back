/** `npm run openapi` (after the OpenAPI document) → writes docs/authz-seed.json from the seed modules. */
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { AUTHZ_SEED_PATH, authzSeedJson } from '../prisma/authz-seed.js';

const out = path.resolve(import.meta.dirname, '..', AUTHZ_SEED_PATH);
writeFileSync(out, authzSeedJson());
process.stdout.write(`Authorization seed written to ${out}\n`);
