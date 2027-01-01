import type { AppConfig } from '../../config/config.schema.js';
import { ReportGate, RunLostError } from './report-gate.js';

describe('ReportGate', () => {
  const gate = (person: number, all: number) =>
    new ReportGate({ REPORT_RUNS_PER_PERSON: person, REPORT_RUNS_MAX: all, REPORT_TIMEOUT_MS: 10_000 } as AppConfig);
  const open = () => {
    let end!: () => void;
    const done = new Promise<void>((r) => (end = r));
    return { work: () => done, end };
  };

  it('refuses the run too many of a person, then of the server, and frees the place at the end', async () => {
    const g = gate(2, 3);
    const w = open();
    const running = [g.run('a', w.work), g.run('a', w.work)];
    await expect(g.run('a', w.work)).rejects.toMatchObject({
      code: 'RATE_LIMITED',
      details: { reason: 'TOO_MANY_RUNNING', scope: 'PERSON', max: 2 },
    });
    running.push(g.run('b', w.work));
    await expect(g.run('c', w.work)).rejects.toMatchObject({ details: { scope: 'SERVER', max: 3 } });
    w.end();
    await Promise.all(running);
    await expect(g.run('a', () => Promise.resolve(1))).resolves.toBe(1);
  });

  it('the people of one organization never have the last place, however many they are', async () => {
    const g = gate(2, 3);
    const w = open();
    const running = [g.run('A|1', w.work), g.run('A|2', w.work)];
    await expect(g.run('A|3', w.work)).rejects.toMatchObject({ details: { scope: 'SERVER', max: 2 } });
    running.push(g.run('B|1', w.work));
    await expect(g.run('B|2', w.work)).rejects.toMatchObject({ details: { scope: 'SERVER', max: 3 } });
    w.end();
    await Promise.all(running);
    await expect(g.run('A|3', () => Promise.resolve(1))).resolves.toBe(1);
  });

  it('a run that fails frees its place too', async () => {
    const g = gate(1, 1);
    await expect(g.run('a', () => Promise.reject(new Error('x')))).rejects.toThrow('x');
    await expect(g.run('b', () => Promise.resolve(2))).resolves.toBe(2);
  });

  it('gives up a run that never ends: its place is free once, and nothing more of it may start', async () => {
    vi.useFakeTimers();
    try {
      const g = gate(1, 2);
      const w = open();
      let told: AbortSignal | undefined;
      const lost = g.run('a', (signal) => {
        told = signal;
        return w.work();
      });
      const given = expect(lost).rejects.toBeInstanceOf(RunLostError);
      await vi.advanceTimersByTimeAsync(59_000);
      expect(told?.aborted).toBe(false);
      await expect(g.run('a', () => Promise.resolve(1))).rejects.toMatchObject({ code: 'RATE_LIMITED' });
      await vi.advanceTimersByTimeAsync(1_000);
      await given;
      expect(told?.aborted).toBe(true);
      // the work comes to an end after all: it frees no place of somebody else
      const next = open();
      const running = [g.run('a', next.work), g.run('b', next.work)];
      w.end();
      await vi.advanceTimersByTimeAsync(0);
      await expect(g.run('a', next.work)).rejects.toMatchObject({ details: { scope: 'PERSON', max: 1 } });
      await expect(g.run('c', next.work)).rejects.toMatchObject({ details: { scope: 'SERVER', max: 2 } });
      next.end();
      await Promise.all(running);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});
