import { z } from 'zod';
import { unknownFields } from '../../test/support/contract-check.js';

it('fields an answer has and its contract does not, at every depth', () => {
  const schema = z.object({
    id: z.string(),
    list: z.array(z.object({ a: z.number() })),
    any: z.record(z.string(), z.unknown()),
  });
  const sent = { id: 'x', kind: 'k', list: [{ a: 1 }, { a: 2, b: null }], any: { free: { x: 1 } } };
  expect(unknownFields(sent, schema.parse(sent))).toEqual(['kind', 'list.1.b']);
});
