import { FACTS, isLockTimeout, nextChunk } from './facts.service.js';

describe('KPI facts job: chunk size and lock timeout (PHASE11 §2.6)', () => {
  it('a chunk that took longer than the goal shrinks below it; a fast one grows by half; within limits', () => {
    expect(nextChunk(500, 2_000)).toBe(Math.floor((500 * 1_000) / 2_000 / 1.2));
    expect(nextChunk(500, 700)).toBe(500);
    expect(nextChunk(500, 100)).toBe(750);
    expect(nextChunk(FACTS.maxChunk, 1)).toBe(FACTS.maxChunk);
    expect(nextChunk(FACTS.minChunk, 60_000)).toBe(FACTS.minChunk);
    // converges near the goal for a linear cost (2 ms per person-day)
    let size: number = FACTS.firstChunk;
    for (let i = 0; i < 20; i++) size = nextChunk(size, size * 2);
    expect(size * 2).toBeLessThanOrEqual(FACTS.chunkGoalMs);
    expect(size * 2).toBeGreaterThan(FACTS.chunkGoalMs / 4);
  });

  it('recognises lock_not_available (55P03) from the driver, Prisma and the message', () => {
    expect(isLockTimeout({ code: '55P03' })).toBe(true);
    expect(isLockTimeout({ code: 'P2010', meta: { code: '55P03' } })).toBe(true);
    expect(isLockTimeout(new Error('canceling statement due to lock timeout'))).toBe(true);
    expect(isLockTimeout({ code: '40P01' })).toBe(false);
    expect(isLockTimeout(null)).toBe(false);
  });
});
