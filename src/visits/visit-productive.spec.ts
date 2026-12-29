import { describe, expect, it } from 'vitest';
import { DEFAULT_WORKFLOWS } from '../../prisma/seed-workflows.js';
import type { Tx } from '../prisma/prisma.service.js';
import { decideProductive } from './visit-execution.service.js';
import { productiveBy } from './visit-productive.js';
import { PRODUCTIVE_RULES } from './visit-rules.js';

/**
 * The completion (decideProductive) and the later checks (recheckProductive: the one-time filling, a task that changes)
 * decide with the same rule: every rule × outcome × form × task gives the same answer in both.
 */
const TASK = DEFAULT_WORKFLOWS.find((w) => w.key === 'task')!.definition;

describe('productive: completion and later checks agree (B3d)', () => {
  const tx = (o: { outcome: boolean; task: boolean }) =>
    ({
      $queryRaw: () => Promise.resolve([{ metadata: { productive: o.outcome } }]),
      workflowDefinition: {
        findFirst: () => Promise.resolve({ id: 'w', version: 1, definition: TASK }),
      },
      task: { findFirst: () => Promise.resolve(o.task ? { id: 't' } : null) },
    }) as unknown as Tx;

  for (const rule of PRODUCTIVE_RULES)
    for (const outcome of [false, true])
      for (const form of [false, true])
        for (const task of [false, true])
          it(`${rule} outcome=${outcome} form=${form} task=${task}`, async () => {
            const a = await decideProductive(tx({ outcome, task }), rule, ['X'], form, 'v');
            expect(a).toBe(productiveBy(rule, { outcome, form, task }));
          });
});
