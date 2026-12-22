import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { componentRefs } from './api-docs.js';
import { unresolvedRefs } from './refs.js';

describe('OpenAPI references', () => {
  it('every $ref of docs/openapi.json resolves', () => {
    const doc = JSON.parse(readFileSync(new URL('../../docs/openapi.json', import.meta.url), 'utf8')) as unknown;
    expect(unresolvedRefs(doc)).toEqual([]);
  });
  it('detects dangling refs and rewrites zod definitions to components', () => {
    expect(
      unresolvedRefs({
        a: { $ref: '#/definitions/X' },
        components: { schemas: { Y: {} } },
        b: { $ref: '#/components/schemas/Y' },
      }),
    ).toEqual(['#/definitions/X']);
    expect(
      componentRefs({ allOf: [{ $ref: '#/definitions/NotifyChannel' }], definitions: { NotifyChannel: {} } }),
    ).toEqual({
      allOf: [{ $ref: '#/components/schemas/NotifyChannel' }],
    });
  });
});
