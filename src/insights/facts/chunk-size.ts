import type { AppConfig } from '../../config/config.schema.js';

/**
 * Size of the next chunk of a facts job (§2.6 "short write transactions"): measured from the last transaction, aimed at
 * `goalMs`, within `min`..`max` (configuration, so that a slow server or an organization with many forms finds its own
 * size). The figures never depend on the size: every chunk writes complete (person, day) rows.
 */
export type ChunkLimits = { goalMs: number; min: number; max: number; first: number };

export function chunkLimitsOf(
  c: Pick<AppConfig, 'FACTS_TX_GOAL_MS' | 'FACTS_CHUNK_MIN' | 'FACTS_CHUNK_MAX'>,
): ChunkLimits {
  const min = Math.min(c.FACTS_CHUNK_MIN, c.FACTS_CHUNK_MAX);
  const max = Math.max(c.FACTS_CHUNK_MIN, c.FACTS_CHUNK_MAX);
  // the first chunk of a process is small: it measures before it grows
  return { goalMs: c.FACTS_TX_GOAL_MS, min, max, first: Math.min(max, Math.max(min, 200)) };
}

/**
 * Slower than the goal: shrinks in proportion, with a margin (the next one lands below the goal). Faster than half the
 * goal: grows by half (its projection stays under 75 % of the goal). Otherwise it stays.
 */
export function nextChunk(size: number, ms: number, l: ChunkLimits): number {
  const per = Math.max(ms, 1) / Math.max(size, 1);
  const next = ms > l.goalMs ? Math.floor(l.goalMs / per / 1.2) : ms < l.goalMs / 2 ? Math.floor(size * 1.5) : size;
  return Math.min(l.max, Math.max(l.min, next));
}

/**
 * Next block size when a block has a fixed cost besides its per-row cost (review W1): like {@link nextChunk}, but a
 * block that was made smaller and did not become proportionally faster (it took more than 1.5 × its share of the
 * reference block's time) is not made smaller again — a smaller block would only add more fixed costs. The reference
 * is the last larger block that was measured: it is kept while the size is held, so the hold lasts until a larger block
 * has been tried (B3c code review C4: before, it lasted for one block only).
 */
export type BlockMeasure = { size: number; ms: number };
export function nextBlock(
  ref: BlockMeasure | null,
  cur: BlockMeasure,
  l: ChunkLimits,
): { size: number; ref: BlockMeasure } {
  const next = nextChunk(cur.size, cur.ms, l);
  if (!ref || next >= cur.size || cur.size >= ref.size) return { size: next, ref: cur };
  const share = ref.ms * (cur.size / Math.max(ref.size, 1));
  return cur.ms > 1.5 * share ? { size: cur.size, ref } : { size: next, ref: cur };
}
