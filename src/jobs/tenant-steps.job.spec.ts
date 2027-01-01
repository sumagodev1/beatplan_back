import { afterEach, describe, expect, it } from 'vitest';
import type { JobContext } from './scheduled-job.js';
import { type StepRound, TenantStepsJob } from './tenant-steps.job.js';

const ORGS = ['A', 'B', 'C', 'D'];
let timezone = 'UTC';
let reads = 0;
// a list that is not ordered may come in another order each time
const shuffled = () => (++reads % 2 ? ORGS : [...ORGS].reverse());
const prisma = {
  client: {
    tenant: {
      findMany: (o: { where: { id?: string }; orderBy?: { id?: string } }) =>
        Promise.resolve(
          (o.orderBy?.id === 'asc' ? ORGS : shuffled())
            .filter((x) => !o.where.id || o.where.id === x)
            .map((id) => ({ id })),
        ),
      findUniqueOrThrow: () => Promise.resolve({ timezone, status: 'ACTIVE' }),
    },
  },
  withSessionLock: async (_k: string, fn: () => Promise<unknown>) => ({ locked: true, value: await fn() }),
  withTenant: (_t: string, fn: (tx: unknown) => Promise<unknown>) => fn({}),
};
const entitlements = { enabledModules: () => Promise.resolve([]) };

class Job extends TenantStepsJob {
  key = 'test.job';
  description = '';
  runAt = '00:00';
}

/** a work step, a late step and a step with a round of its own; each turn step lets one organization work a round */
function make(log: string[]) {
  const j = new Job(prisma as never, entitlements as never);
  j.addStep({ key: 'work', order: 1, runChunked: (_i, t) => (log.push(`work:${t}`), Promise.resolve({})) });
  const turn = (key: string) => (_i: unknown, t: string, _d: unknown, _h: unknown, _n: unknown, round: StepRound) => {
    // the budget is spent after the first organization (the first always may)
    if (round.worked) {
      if (!round.stoppedAt) Object.assign(round, { stoppedAt: t, stoppedWorked: false });
      return Promise.resolve({});
    }
    round.worked = true;
    log.push(`${key}:${t}`);
    return Promise.resolve({});
  };
  j.addStep({ key: 'late', order: 30, late: true, runChunked: turn('late') });
  j.addStep({ key: 'own', order: 40, ownRound: true, runChunked: turn('own') });
  return j;
}
const ctx = (tenantId?: string) =>
  ({ trigger: 'SCHEDULE', asOf: '2027-01-08', asOfFixed: false, tenantId }) as JobContext;
const turns = (log: string[]) => log.filter((x) => !x.startsWith('work')).join(' ');

describe('TenantStepsJob turns', () => {
  it('the work of every organization first, then the late steps and each own round, organizations in turn', async () => {
    const log: string[] = [];
    const j = make(log);
    await j.run(ctx());
    expect(log).toEqual(['work:A', 'work:B', 'work:C', 'work:D', 'late:A', 'own:A']);
    log.length = 0;
    for (let i = 0; i < 4; i++) await j.run(ctx());
    expect(turns(log)).toBe('late:B own:B late:C own:C late:D own:D late:A own:A');
  });

  it('a manual run for one organization leaves the turn of the round as it was (late and own)', async () => {
    const log: string[] = [];
    const j = make(log);
    await j.run(ctx());
    log.length = 0;
    await j.run(ctx('D'));
    expect(log).toEqual(['work:D', 'late:D', 'own:D']);
    log.length = 0;
    await j.run(ctx());
    // B's turn, as after the first round: D's manual run did not move it
    expect(turns(log)).toBe('late:B own:B');
  });
});

describe('TenantStepsJob: the day of a run by hand', () => {
  afterEach(() => {
    timezone = 'UTC';
  });

  it('a retention step never gets a day that has not begun for the organization; the work gets the day given', async () => {
    const got: string[] = [];
    const j = new Job(prisma as never, entitlements as never);
    const note = (key: string, day: string) => (got.push(`${key} ${day}`), Promise.resolve({}));
    j.addStep({ key: 'work', order: 1, run: (_x, _t, day) => note('work', day) });
    j.addStep({ key: 'old', order: 2, retention: true, run: (_x, _t, day) => note('old', day) });
    j.addStep({ key: 'parts', order: 3, retention: true, runChunked: (_i, _t, day) => note('parts', day) });
    const run = async (day?: string) => {
      got.length = 0;
      await j.runTenant('A', { day, now: new Date('2027-01-08T03:00:00Z') });
      return got.join(', ');
    };
    timezone = 'America/New_York'; // still the evening of the 7th
    expect(await run('2027-01-08')).toBe('work 2027-01-08, old 2027-01-07, parts 2027-01-07');
    expect(await run('2027-01-05')).toBe('work 2027-01-05, old 2027-01-05, parts 2027-01-05');
    expect(await run()).toBe('work 2027-01-07, old 2027-01-07, parts 2027-01-07');
    timezone = 'Pacific/Auckland'; // already the 8th
    expect(await run('2027-01-08')).toBe('work 2027-01-08, old 2027-01-08, parts 2027-01-08');
  });
});
