/** Types of scripts/closure-history-fill.mjs (for the tests). */
export function fillClosureHistory(opts: {
  connectionString: string;
  targetMs?: number;
  block?: number;
  maxBlocks?: number;
  log?: (line: string) => void;
}): Promise<{ trees: number; blocks: number; rows: number; maxBlockMs: number; stopped: boolean }>;
