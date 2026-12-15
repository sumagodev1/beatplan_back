/**
 * `npm run openapi` (after the OpenAPI document) → writes docs/authz-seed.json and docs/ROLE_PERMISSION_CHANNEL_MATRIX.md
 * from the seed modules; the matrix is also copied to the workspace docs/generated/ when that folder exists.
 */
import { existsSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { AUTHZ_SEED_PATH, authzSeedJson } from '../prisma/authz-seed.js';
import { AUTHZ_MATRIX_PATH, buildAuthzMatrix } from '../prisma/authz-matrix.js';

const root = path.resolve(import.meta.dirname, '..');
const out = path.resolve(root, AUTHZ_SEED_PATH);
writeFileSync(out, authzSeedJson());
process.stdout.write(`Authorization seed written to ${out}\n`);
const matrix = buildAuthzMatrix();
writeFileSync(path.resolve(root, AUTHZ_MATRIX_PATH), matrix);
const workspace = path.resolve(root, '..', 'docs', 'generated');
if (existsSync(workspace)) writeFileSync(path.join(workspace, path.basename(AUTHZ_MATRIX_PATH)), matrix);
process.stdout.write(`Role / permission / channel matrix written to ${AUTHZ_MATRIX_PATH}\n`);
