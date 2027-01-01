/**
 * A typed text as it stands, for a pattern of LIKE: `\`, `%` and `_` mean themselves. Prisma's `startsWith`, `endsWith`,
 * `contains` and every text filter with `mode: 'insensitive'` (also `equals`) are such patterns and escape nothing.
 */
export const likeText = (text: string): string => text.replace(/[\\%_]/g, (c) => `\\${c}`);
