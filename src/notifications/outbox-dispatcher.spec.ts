import { afterEach, describe, expect, it, vi } from 'vitest';
import { jobsEnabled, type AppConfig } from '../config/config.schema.js';
import { OutboxDispatcher } from './outbox-dispatcher.js';

/** Simulator H1: the dispatcher and the job scheduler share one switch — unset JOBS_ENABLED = on (except tests). */
describe('outbox dispatcher start-up (simulator H1)', () => {
  afterEach(() => vi.restoreAllMocks());
  const make = (cfg: Partial<AppConfig>) =>
    new OutboxDispatcher({} as never, {} as never, {} as never, { OUTBOX_POLL_MS: 2000, ...cfg } as AppConfig);

  it('jobsEnabled: unset = on in dev / production, off in test; explicit value wins', () => {
    expect(jobsEnabled({ JOBS_ENABLED: undefined, NODE_ENV: 'development' })).toBe(true);
    expect(jobsEnabled({ JOBS_ENABLED: undefined, NODE_ENV: 'production' })).toBe(true);
    expect(jobsEnabled({ JOBS_ENABLED: undefined, NODE_ENV: 'test' })).toBe(false);
    expect(jobsEnabled({ JOBS_ENABLED: false, NODE_ENV: 'development' })).toBe(false);
    expect(jobsEnabled({ JOBS_ENABLED: true, NODE_ENV: 'test' })).toBe(true);
  });

  it('starts polling with JOBS_ENABLED unset (development)', async () => {
    const spy = vi.spyOn(globalThis, 'setInterval');
    const d = make({ JOBS_ENABLED: undefined, NODE_ENV: 'development' });
    d.onApplicationBootstrap();
    expect(spy).toHaveBeenCalledWith(expect.any(Function), 2000);
    await d.onModuleDestroy();
  });

  it('stays off with JOBS_ENABLED=false and in tests', () => {
    const spy = vi.spyOn(globalThis, 'setInterval');
    make({ JOBS_ENABLED: false, NODE_ENV: 'development' }).onApplicationBootstrap();
    make({ JOBS_ENABLED: undefined, NODE_ENV: 'test' }).onApplicationBootstrap();
    expect(spy).not.toHaveBeenCalled();
  });
});
