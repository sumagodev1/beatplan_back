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
