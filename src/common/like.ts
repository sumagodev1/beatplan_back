/**
 * A typed text as it stands, for a pattern of LIKE: `\`, `%` and `_` mean themselves. Prisma's `startsWith`, `endsWith`,
 * `contains` and every text filter with `mode: 'insensitive'` (also `equals`) are such patterns and escape nothing.
 * `like.spec.ts` turns red when a filter or an `ILIKE` gets a text that did not go through here.
 */
export const likeText = (text: string): string => text.replace(/[\\%_]/g, (c) => `\\${c}`);

const mode = 'insensitive' as const;
/** Filter: the same text, without regard to capitals. */
export const sameText = (text: string) => ({ equals: likeText(text), mode });
/** Filter: the text somewhere in it, without regard to capitals. */
export const hasText = (text: string) => ({ contains: likeText(text), mode });
/** Filter: starts with the text, without regard to capitals. */
export const startsText = (text: string) => ({ startsWith: likeText(text), mode });
