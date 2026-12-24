import { appendFileSync } from 'node:fs';
import { expect, inject } from 'vitest';

/**
 * Test-only record of server errors: the suites run with LOG_LEVEL=silent, so the cause of an unexpected 500 would be
 * lost. Every `logger.error` call that carries an error (the exception filter logs all unexpected errors and every 503 of
 * a busy database this way) becomes one JSON line in a file per run: test, message, name, code, stack. No request data;
 * personal data and secrets that a message might repeat are masked.
 */
const SECRETS: [RegExp, string][] = [
  [/\$argon2[^\s'"`]+/g, '[hash]'],
  [/\beyJ[\w-]+\.[\w-]+(?:\.[\w-]+)?/g, '[token]'],
  [/\bBearer\s+\S+/gi, 'Bearer [token]'],
  [/\b[0-9a-f]{40,}\b/gi, '[hash]'],
  [/(postgres(?:ql)?:\/\/)[^\s@]+@/gi, '$1[login]@'],
  [/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g, '[email]'],
  [/(?<![\w-])\+?\d{10,15}(?![\w-])/g, '[number]'],
  [/((?:password|secret|token|otp|code)\w*["']?\s*[:=]\s*)(["'`])[^"'`]*\2/gi, '$1[secret]'],
];
export const mask = (s: string): string => SECRETS.reduce((t, [re, by]) => t.replace(re, by), s);

type ErrorLike = { name?: unknown; message?: unknown; code?: unknown; stack?: unknown; cause?: unknown };

/** One error as it is written: a validation error of Prisma repeats the arguments of the call, only its reason is kept. */
export function describeError(e: unknown): Record<string, unknown> {
  if (typeof e !== 'object' || e === null) return { message: mask(String(e)).slice(0, 1000) };
  const x = e as ErrorLike;
  const text = (v: unknown) => (typeof v === 'string' ? v : '');
  const name = text(x.name) || 'Error';
  const full = text(x.message).trim();
  const message = name === 'PrismaClientValidationError' ? (full.split('\n').at(-1) ?? '') : full;
  const frames = text(x.stack)
    .split('\n')
    .filter((l) => /^\s+at /.test(l))
    .slice(0, 25);
  return {
    name,
    message: mask(message).slice(0, 2000),
    ...(x.code === undefined ? {} : { code: x.code }),
    stack: frames.map((l) => mask(l.trim())),
    ...(x.cause && typeof x.cause === 'object' ? { cause: describeCause(x.cause) } : {}),
  };
}
const describeCause = (c: object) => {
  const x = c as Record<string, unknown>;
  const keep = ['kind', 'code', 'originalCode', 'message', 'originalMessage'].filter((k) => typeof x[k] === 'string');
  return Object.fromEntries(keep.map((k) => [k, mask(x[k] as string).slice(0, 1000)]));
};

let installed = false;
/** Called by createHarness; one wrapper per test file (module graph). */
export async function recordServerErrors(): Promise<void> {
  if (installed) return;
  installed = true;
  const { logger } = await import('../../src/common/logging/logger.js');
  const file = inject('errorLog');
  const original: (...a: unknown[]) => void = logger.error.bind(logger);
  logger.error = (...args: unknown[]) => {
    const [first, message] = args;
    const err = first instanceof Error ? first : (first as { err?: unknown } | undefined)?.err;
    // pino-http's own line about the same answer names no cause
    if (err !== undefined && message !== 'request errored') {
      const line = {
        at: new Date().toISOString(),
        test: expect.getState().currentTestName ?? expect.getState().testPath ?? null,
        log: typeof message === 'string' ? mask(message) : null,
        ...describeError(err),
      };
      appendFileSync(file, `${JSON.stringify(line)}\n`);
    }
    original(...args);
  };
}
