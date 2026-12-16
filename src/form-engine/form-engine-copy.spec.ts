import { readFileSync } from 'node:fs';
import path from 'node:path';

/** The backend runs the SAME engine the clients vendor: src/form-engine/index.ts is a verbatim copy (npm run gen:engine). */
describe('vendored form engine', () => {
  it('src/form-engine/index.ts equals packages/form-engine/src/index.ts', () => {
    const root = path.resolve(import.meta.dirname, '..', '..');
    const a = readFileSync(path.join(root, 'packages/form-engine/src/index.ts'), 'utf8');
    const b = readFileSync(path.join(root, 'src/form-engine/index.ts'), 'utf8');
    expect(b === a, 'run npm run gen:engine').toBe(true);
  });
});
