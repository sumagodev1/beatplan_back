import { readFileSync } from 'node:fs';
import { afterEach, inject } from 'vitest';

/** A failed test names the server errors that happened while it ran and the file that holds them (support/error-log.ts). */
let seen = 0;
const lines = () => readFileSync(inject('errorLog'), 'utf8').split('\n').filter(Boolean);
seen = lines().length;

afterEach((ctx) => {
  const all = lines();
  const mine = all.slice(seen);
  seen = all.length;
  if (ctx.task.result?.state !== 'fail') return;
  process.stderr.write(`[server errors] ${mine.length} while "${ctx.task.name}" ran → ${inject('errorLog')}\n`);
  for (const l of mine.slice(0, 5)) {
    const e = JSON.parse(l) as { name: string; code?: string; message: string };
    process.stderr.write(`  ${e.name}${e.code ? ` ${e.code}` : ''}: ${e.message.split('\n').at(-1)}\n`);
  }
});
