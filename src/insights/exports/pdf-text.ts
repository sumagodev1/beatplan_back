/**
 * Text of a PDF page: which of the two bundled fonts a piece of text needs, and where a line may be broken. Joined
 * letters and vowel signs are set by the font itself, so a syllable must always reach it in one piece.
 */
export type Script = 'latin' | 'deva';
export type TextRun = { font: Script; text: string };

const DEVANAGARI = /\p{Script_Extensions=Devanagari}/u;
/** Says how its neighbours are joined; belongs to the text around it. */
const JOINER = /\u200c|\u200d|[\ufe00-\ufe0f]/;
const VIRAMA_END = /\u094d[\u200c\u200d]?$/;

/** What a page can show: no control characters, no marks that turn the direction of the text around, no half characters. */
export const pageText = (s: string) =>
  s
    .replace(/\r\n?/g, '\n')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u00a0\u2028\u2029]/g, ' ')
    .replace(/[\u00ad\u200b\u200e\u200f\u202a-\u202e\u2060\u2066-\u2069\ufeff]/g, '')
    .replace(/\p{Surrogate}/gu, '\ufffd');

/** Text cut into pieces of one font. Spaces and signs stay with the piece before them. */
export function runsOf(text: string): TextRun[] {
  const out: TextRun[] = [];
  for (const c of text) {
    const last = out.at(-1);
    if (last && (JOINER.test(c) || c === ' ')) last.text += c;
    else {
      const font: Script = DEVANAGARI.test(c) ? 'deva' : 'latin';
      if (last?.font === font) last.text += c;
      else out.push({ font, text: c });
    }
  }
  return out;
}

const clusters = new Intl.Segmenter('hi', { granularity: 'grapheme' });
/** Pieces a word may be broken into: whole syllables (क्ष, र्थि), however old the character tables of Node are. */
export function syllables(word: string): string[] {
  const out: string[] = [];
  for (const { segment } of clusters.segment(word)) {
    const last = out.at(-1);
    if (last !== undefined && VIRAMA_END.test(last)) out[out.length - 1] = last + segment;
    else out.push(segment);
  }
  return out;
}

export const ELLIPSIS = '…';

/** Lines no wider than `width`; a word that is too long is broken between syllables; `max` lines, then an ellipsis. */
export function wrap(text: string, width: number, max: number, measure: (s: string) => number): string[] {
  const lines: string[] = [];
  const space = measure(' ');
  // no more is ever shown, so a text of a million characters costs no more than a long one
  const shown = text.length > max * 400 ? `${text.slice(0, max * 400)}${ELLIPSIS}` : text;
  for (const part of shown.split('\n')) {
    let line = '';
    let used = 0;
    const next = () => {
      lines.push(line);
      line = '';
      used = 0;
    };
    for (const word of part.split(' ')) {
      if (lines.length > max) break;
      if (!word) continue;
      const w = measure(word);
      const gap = line ? space : 0;
      if (used + gap + w <= width) {
        line += (line ? ' ' : '') + word;
        used += gap + w;
        continue;
      }
      if (line) next();
      if (w <= width) {
        line = word;
        used = w;
        continue;
      }
      for (const s of syllables(word)) {
        const sw = measure(s);
        if (line && used + sw > width) next();
        line += s;
        used += sw;
      }
    }
    next();
    if (lines.length > max) break;
  }
  if (lines.length <= max) return lines;
  const cut = lines.slice(0, max);
  let last = syllables(cut[max - 1]!);
  while (last.length && measure(last.join('') + ELLIPSIS) > width) last = last.slice(0, -1);
  cut[max - 1] = last.join('').trimEnd() + ELLIPSIS;
  return cut;
}
