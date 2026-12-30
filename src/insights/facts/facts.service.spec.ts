import { vi } from 'vitest';
import type { AppConfig } from '../../config/config.schema.js';
import { type ChunkLimits, chunkLimitsOf, nextBlock, nextChunk } from './chunk-size.js';
import { FactsService, isLockTimeout } from './facts.service.js';

const L: ChunkLimits = { goalMs: 500, min: 20, max: 2_000, first: 200 };

describe('KPI facts job: chunk size and lock timeout (PHASE11 §2.6)', () => {
  it('a chunk slower than the goal shrinks below it; a fast one grows by half; within the limits', () => {
    expect(nextChunk(1_000, 2_000, L)).toBe(Math.floor(500 / 2 / 1.2)); // 2 ms per person-day → 208
    expect(nextChunk(500, 300, L)).toBe(500); // between half the goal and the goal: stays
    expect(nextChunk(200, 20, L)).toBe(300); // fast: grows by half
    expect(nextChunk(1_000, 200, L)).toBe(1_500);
    expect(nextChunk(L.max, 1, L)).toBe(L.max);
    expect(nextChunk(L.min, 60_000, L)).toBe(L.min);
    // converges below the goal for a linear cost (2 ms per person-day)
    let size = L.first;
    for (let i = 0; i < 20; i++) size = nextChunk(size, size * 2, L);
    expect(size * 2).toBeLessThanOrEqual(L.goalMs);
    expect(size * 2).toBeGreaterThan(L.goalMs / 4);
  });

  it('a block with a fixed cost: a shrink that did not pay is not repeated, for as long as the size is held (W1, C4)', () => {
    // fixed 1 s per block + 0.1 ms per person: 2 000 → 1.2 s, shrinks once; 625 takes 1.06 s (not 0.375 s): stays
    const cost = (n: number) => 1_000 + n * 0.1;
    const first = { size: 2_000, ms: cost(2_000) };
    const s2 = nextBlock(null, first, L);
    expect(s2.size).toBeLessThan(2_000);
    const second = { size: s2.size, ms: cost(s2.size) };
    expect(nextBlock(s2.ref, second, L).size).toBe(second.size);
    // C4: over many blocks it stays there (before: held for one block, then shrank again down to the minimum)
    let ref: { size: number; ms: number } | null = null;
    let size = 2_000;
    const seq: number[] = [];
    for (let i = 0; i < 16; i++) {
      seq.push(size);
      const n = nextBlock(ref, { size, ms: cost(size) }, L);
      ref = n.ref;
      size = n.size;
    }
    expect(new Set(seq.slice(1))).toEqual(new Set([second.size]));
    // a proportional cost still shrinks on (2 ms per person)
    const a = { size: 1_000, ms: 2_000 };
    const b0 = nextBlock(null, a, L);
    const b = { size: b0.size, ms: b0.size * 2 };
    expect(nextBlock(b0.ref, b, L).size).toBe(nextChunk(b.size, b.ms, L));
    // growing is never held back
    expect(nextBlock({ size: 400, ms: 900 }, { size: 200, ms: 50 }, L).size).toBe(300);
  });

  it('limits come from the configuration (a swapped pair is put in order)', () => {
    const c = (g: number, min: number, max: number) =>
      chunkLimitsOf({ FACTS_TX_GOAL_MS: g, FACTS_CHUNK_MIN: min, FACTS_CHUNK_MAX: max });
    expect(c(500, 20, 2_000)).toEqual({ goalMs: 500, min: 20, max: 2_000, first: 200 });
    expect(c(1_000, 5_000, 50)).toEqual({ goalMs: 1_000, min: 50, max: 5_000, first: 200 });
    expect(c(500, 1, 100).first).toBe(100);
  });

  it('the job measures every chunk: on a server that becomes slow the next chunk is smaller and back under the goal', async () => {
    let clock = 0;
    // the job measures with the monotonic clock
    const spy = vi.spyOn(performance, 'now').mockImplementation(() => clock);
    try {
      const svc = new FactsService(
        { FACTS_TX_GOAL_MS: 500, FACTS_CHUNK_MIN: 20, FACTS_CHUNK_MAX: 2_000 } as AppConfig,
        null as never,
        null as never,
        null as never,
        null as never,
        null as never,
        null as never,
      );
      vi.spyOn(svc, 'runRanges').mockResolvedValue({});
      let left = 20_000;
      let msPerDay = 0.1; // fast at first
      const sizes: number[] = [];
      const times: number[] = [];
      vi.spyOn(svc, 'chunkOnce').mockImplementation((_tx, _t, _d, limit) => {
        const n = Math.min(left, limit);
        left -= n;
        if (sizes.length === 6) msPerDay = 0.5; // the server becomes 5 times slower
        sizes.push(n);
        times.push(n * msPerDay);
        clock += n * msPerDay;
        return Promise.resolve(n);
      });
      // the only statement of its own: the count of person-days set aside (B3d code review M1)
      const tx = { $queryRaw: () => Promise.resolve([{ n: 0 }]) };
      const r = await svc.runMarks((fn) => fn(tx as never), 't', '2027-01-10');
      expect(r.factDays).toBe(20_000);
      expect(sizes[0]).toBe(200);
      expect(sizes[5]).toBeGreaterThan(sizes[0]!); // it grew while fast
      expect(times[6]).toBeGreaterThan(500); // the one slow chunk
      expect(sizes[7]).toBeLessThan(sizes[6]!); // then smaller …
      expect(Math.max(...times.slice(7))).toBeLessThanOrEqual(500); // … and every later one under the goal
      expect(Math.max(...sizes)).toBeLessThanOrEqual(2_000);
      expect(svc.longestTxSize.get('marks')).toBe(sizes[6]);
    } finally {
      spy.mockRestore();
    }
  });

  it('recognises lock_not_available (55P03) from the driver, Prisma and the message', () => {
    expect(isLockTimeout({ code: '55P03' })).toBe(true);
    expect(isLockTimeout({ code: 'P2010', meta: { code: '55P03' } })).toBe(true);
    expect(isLockTimeout(new Error('canceling statement due to lock timeout'))).toBe(true);
    expect(isLockTimeout({ code: '40P01' })).toBe(false);
    expect(isLockTimeout(null)).toBe(false);
  });
});
