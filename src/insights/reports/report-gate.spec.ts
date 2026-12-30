import type { AppConfig } from '../../config/config.schema.js';
import { ReportGate } from './report-gate.js';

describe('ReportGate', () => {
  const gate = (person: number, all: number) =>
    new ReportGate({ REPORT_RUNS_PER_PERSON: person, REPORT_RUNS_MAX: all } as AppConfig);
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

  it('a run that fails frees its place too', async () => {
    const g = gate(1, 1);
    await expect(g.run('a', () => Promise.reject(new Error('x')))).rejects.toThrow('x');
    await expect(g.run('b', () => Promise.resolve(2))).resolves.toBe(2);
  });
});
