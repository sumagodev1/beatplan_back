import { spawn } from 'node:child_process';
import { createHarness, describeDb, type Harness, seedTestTenant } from '../support/harness.js';

/** Review M1: the connection that holds the session lock of a job is closed by the database. */
describeDb('Session lock — the database closes its connection while the job works', () => {
  let h: Harness;
  let tenantId: string;
  beforeAll(async () => {
    h = await createHarness();
    tenantId = (await seedTestTenant(h, 'LOCK')).tenantId;
  });
  afterAll(async () => h?.close());

  const run = (when: string, script = 'session-lock-child', env: Record<string, string> = {}) =>
    new Promise<{ code: number | null; out: Record<string, unknown> | null; err: string }>((ok) => {
      const child = spawn(process.execPath, ['--import', 'tsx', `test/support/${script}.ts`, tenantId, when], {
        env: { ...process.env, LOG_LEVEL: 'silent', ...env },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let out = '';
      let err = '';
      child.stdout.on('data', (b: Buffer) => (out += b.toString()));
      child.stderr.on('data', (b: Buffer) => (err += b.toString()));
      child.on('close', (code) => {
        const line = out.trim().split('\n').at(-1);
        ok({ code, out: line ? (JSON.parse(line) as Record<string, unknown>) : null, err });
      });
    });

  it('control: without the loss the same write is saved', async () => {
    const r = await run('control');
    expect(r.out, r.err).toMatchObject({ closed: null, out: 'committed', again: 'ok' });
    expect(r.out!.written).toBeGreaterThan(0);
  });

  it('the scheduler ticks while the database cannot be reached: the process lives on', async () => {
    const r = await run('tick', 'scheduler-child', { DATABASE_URL: 'postgresql://nobody:x@127.0.0.1:9/none' });
    expect(r.out, r.err).toEqual({ alive: true });
    expect(r.code).toBe(0);
  });

  it.each([
    ['idle', 'finished'],
    ['before-write', 'SessionLockLostError'],
    ['before-commit', 'SessionLockLostError'],
  ])('%s: the process lives on, nothing is written without the lock, the next run gets it', async (when, out) => {
    const r = await run(when);
    expect(r.out, r.err).toEqual({ closed: 1, out, again: 'ok', written: 0 });
    expect(r.code).toBe(0);
  });
});
