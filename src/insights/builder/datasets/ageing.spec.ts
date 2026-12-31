import { describe, expect, it } from 'vitest';
import { Prisma } from '../../../generated/prisma/client.js';
import type { SourceContext } from '../builder-types.js';
import { ageingFields } from './ageing.js';
import { CORE_DATASETS } from './core.js';

const ctx: SourceContext = {
  tenantId: 't-1',
  today: '2026-12-30',
  timezone: 'Asia/Kolkata',
  weekStart: 1,
  distance: null,
};

describe('ageing fields (§5.5)', () => {
  it('every dataset with a workflow has days_in_state and ageing_bucket, the others none', () => {
    for (const d of CORE_DATASETS) {
      const keys = ageingFields(d).map((f) => f.key);
      expect(keys, d.key).toEqual(d.workflow ? ['days_in_state', 'ageing_bucket'] : []);
      expect(
        d.fields.some((f) => keys.includes(f.key)),
        `${d.key} has its own field of that name`,
      ).toBe(false);
    }
  });

  it('reads the log of its own workflow with the tenant and the day as parameters', () => {
    const task = CORE_DATASETS.find((d) => d.key === 'task')!;
    const [days, bucket] = ageingFields(task);
    const sql = days!.sql(Prisma.sql`s`, ctx);
    expect(sql.sql).toContain('workflow_transitions_log');
    expect(sql.values).toEqual(expect.arrayContaining(['2026-12-30', 't-1', 'task', 'Asia/Kolkata']));
    expect(sql.sql).not.toContain('2026-12-30');
    expect([days!.whole, days!.sensitivity, bucket!.list, bucket!.type]).toEqual([
      true,
      'NONE',
      'ageing_bucket',
      'master',
    ]);
  });
});
