import { likeText } from '../../common/like.js';
import type { Tx } from '../../prisma/prisma.service.js';
import { syllables } from '../exports/pdf-text.js';

/** As long as the name of a view that a person types may be (ViewName, src/contracts/builder.ts) */
export const VIEW_NAME_MAX = 120;

/** The beginning of a name, at most `max` long: no character, emoji or joined syllable is cut in half. */
export function cutName(name: string, max = VIEW_NAME_MAX): string {
  if (name.length <= max) return name;
  let out = '';
  for (const s of syllables(name)) {
    if (out.length + s.length > max) break;
    out += s;
  }
  // one letter with a hundred signs on it: between the signs then
  if (!out.trim()) for (const c of name) if (out.length + c.length <= max) out += c;
  return out.trim();
}

/**
 * The name itself when free, else "Name (2)", "Name (3)", … among the live views of this owner (null = the organization);
 * never longer than a typed one (the organization's word inside the name of a supplied view can be that long alone).
 */
export async function freeViewName(
  tx: Tx,
  owner: { tenantId?: string; ownerUserId: string | null },
  full: string,
): Promise<string> {
  const name = cutName(full);
  const base = cutName(full, VIEW_NAME_MAX - 10);
  const rows = await tx.savedReportView.findMany({
    where: { ...owner, deletedAt: null, name: { startsWith: likeText(base), mode: 'insensitive' } },
    select: { name: true },
  });
  const taken = new Set(rows.map((x) => x.name.toLowerCase()));
  if (!taken.has(name.toLowerCase())) return name;
  let n = 2;
  while (taken.has(`${base} (${n})`.toLowerCase())) n++;
  return `${base} (${n})`;
}
