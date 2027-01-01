import { globSync, readFileSync } from 'node:fs';
import { hasText, likeText, sameText, startsText } from './like.js';

/** The pattern is made from a text that went through the helper (or through the same replacement written out). */
const ESCAPED = /likeText\(|\.replace\(\/\[(?:\\\\%_|%_\\\\)\]\/g/;
const FIXED = /^'[^'\\%_]*'$/;

/** From `start` to the end of the value: the comma, bracket or brace that closes it. */
function valueAt(text: string, start: number): string {
  let depth = 0;
  for (let i = start; i < text.length; i++) {
    const c = text[i]!;
    if ('([{'.includes(c)) depth++;
    else if (')]}'.includes(c) && --depth < 0) return text.slice(start, i).trim();
    else if ((c === ',' || c === ';') && depth === 0) return text.slice(start, i).trim();
  }
  return text.slice(start).trim();
}

/** Every pattern in the text of a file that is made from a text nobody escaped. */
function unescaped(text: string): string[] {
  const found: string[] = [];
  const code = text.replace(/^\s*(?:\/\/|\/?\*).*$/gm, '');
  // Prisma: "without regard to capitals" makes a pattern of every filter, so the word stands in the helper only
  for (const m of code.matchAll(/mode\s*:\s*(['"`])insensitive\1|(['"`])insensitive\2/g)) found.push(m[0]);
  for (const m of code.matchAll(/\b(?:startsWith|endsWith|contains|string_\w+)\s*:\s*/g)) {
    const value = valueAt(code, m.index + m[0].length);
    if (!FIXED.test(value) && !/^likeText\(/.test(value) && !/^t\('/.test(value)) found.push(m[0] + value);
  }
  // SQL: the value behind LIKE, or the variable it stands in
  for (const m of code.matchAll(/\bI?LIKE\s+\$\{/gi)) {
    const value = valueAt(code, m.index + m[0].length);
    if (ESCAPED.test(value)) continue;
    const made = /^\w+$/.test(value)
      ? [...code.matchAll(new RegExp(`\\b(?:const|let)\\s+${value}\\b[^=;]*=(?!=)\\s*`, 'g'))].map((d) =>
          valueAt(code, d.index + d[0].length),
        )
      : [];
    // one step further: `%${like}%` and a small function of the same file that makes the pattern
    const names = made.flatMap((x) => [...x.matchAll(/\$\{(\w+)\}|^(\w+)\(/g)].map((n) => n[1] ?? n[2]!));
    const further = names.flatMap((n) =>
      [...code.matchAll(new RegExp(`\\bconst\\s+${n}\\b[^;]*;`, 'g'))].map((d) => d[0]),
    );
    if (!made.length || !made.every((x) => ESCAPED.test(x) || (names.length && further.some((f) => ESCAPED.test(f)))))
      found.push(m[0] + value);
  }
  return found.map((x) => x.replace(/\s+/g, ' ').slice(0, 90));
}

/** Looked at on 2027-01-01: no pattern, or a text that nobody typed. */
const LOOKED_AT: Record<string, string[]> = {
  // `in` compares texts and makes no pattern (exact-match.int-spec.ts runs it)
  'src/people/employee-import.handler.ts': ["mode: 'insensitive'"],
  // a fixed word of the program
  'src/insights/facts/facts.service.ts': ["LIKE ${RETRY + '%'"],
  // the key of a list (letters, digits and _ only, see the contract) between quotation marks, only to warn before a change
  'src/masters/masters.service.ts': ['LIKE ${opt', 'LIKE ${look'],
  // a year as a number
  'src/leave/leave-ledger.ts': ['LIKE ${`YEAR_END:${y}:%`'],
};

describe('a typed text is never a pattern', () => {
  it('the signs of LIKE mean themselves', () => {
    expect(likeText('50%_\\ a')).toBe('50\\%\\_\\\\ a');
    expect(sameText('ravi_k@x.in')).toEqual({ equals: 'ravi\\_k@x.in', mode: 'insensitive' });
    expect(hasText('50%')).toEqual({ contains: '50\\%', mode: 'insensitive' });
    expect(startsText('a\\')).toEqual({ startsWith: 'a\\\\', mode: 'insensitive' });
  });

  it.each([
    "where: { email: { equals: id, mode: 'insensitive' } }",
    'where: { email: { in: ids, mode: "insensitive" } }',
    "const mode = 'insensitive' as const;",
    'where: { name: { contains: q.q } }',
    'where: { action: { startsWith: q.action, not: null } }',
    "where: { code: { startsWith: 'x_' } }",
    'where: { code: { endsWith: `-${code}` } }',
    'Prisma.sql`u.name ILIKE ${`%${q.q}%`}`',
    'const like = `%${q.q}%`;\nPrisma.sql`u.name ILIKE ${like}`',
    'Prisma.sql`u.name like ${like}`',
  ])('found: %s', (code) => expect(unescaped(code)).toHaveLength(1));

  it.each([
    'where: { email: sameText(id) }',
    "where: { mime: { startsWith: 'image/' } }",
    'where: { action: { startsWith: likeText(q.action) } }',
    'Prisma.sql`u.name ILIKE ${`%${likeText(q.q)}%`}`',
    'const like = q.q ? `%${q.q.replace(/[\\\\%_]/g, (m) => `\\\\${m}`)}%` : null;\nPrisma.sql`u.name ILIKE ${like}`',
    "text.startsWith('a') && list.includes(x)",
    "Prisma.sql`reason LIKE 'failed:%'`",
  ])('allowed: %s', (code) => expect(unescaped(code)).toEqual([]));

  it('no file of the server makes a pattern from a text that did not go through likeText', () => {
    const files = globSync('src/**/*.ts').filter(
      (f) => !/\.spec\.ts$|^src\/generated\/|^src\/common\/like\.ts$/.test(f.replaceAll('\\', '/')),
    );
    expect(files.length).toBeGreaterThan(300);
    const wrong = files.flatMap((f) =>
      unescaped(readFileSync(f, 'utf8'))
        .filter((x) => !(LOOKED_AT[f.replaceAll('\\', '/')] ?? []).includes(x))
        .map((x) => `${f}: ${x}`),
    );
    expect(wrong, 'use sameText, hasText, startsText or likeText of src/common/like.ts').toEqual([]);
  });
});
