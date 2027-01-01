import type { Tx } from '../prisma/prisma.service.js';

type Texts = Record<string, string>;
/**
 * A text of the platform with `{{term.<key>}}` in the place of a word that organizations can rename (Terminology). It
 * never leaves the server and is never stored: an app that is already installed would show the braces (P11-K73).
 */
export type TermText = { en: string; hi: string; mr: string };

/** The words of the platform (TERM_CATALOGUE) these texts use; a test compares both lists. */
export const SHIPPED_TERMS: Record<string, TermText> = {
  attendance: { en: 'Attendance', hi: 'उपस्थिति', mr: 'हजेरी' },
  beat: { en: 'Beat', hi: 'बीट', mr: 'बीट' },
  beat_plan: { en: 'Beat plan', hi: 'बीट प्लान', mr: 'बीट प्लॅन' },
  claims: { en: 'Expense claims', hi: 'खर्च दावे', mr: 'खर्च दावे' },
  customer: { en: 'Customer', hi: 'ग्राहक', mr: 'ग्राहक' },
  customers: { en: 'Customers', hi: 'ग्राहक', mr: 'ग्राहक' },
  employee: { en: 'Employee', hi: 'कर्मचारी', mr: 'कर्मचारी' },
  order: { en: 'Order', hi: 'ऑर्डर', mr: 'ऑर्डर' },
  target: { en: 'Target', hi: 'लक्ष्य', mr: 'लक्ष्य' },
  task: { en: 'Task', hi: 'कार्य', mr: 'काम' },
  tasks: { en: 'Tasks', hi: 'कार्य', mr: 'कामे' },
  team: { en: 'Team', hi: 'टीम', mr: 'टीम' },
  territories: { en: 'Territories', hi: 'क्षेत्र', mr: 'क्षेत्रे' },
  territory: { en: 'Territory', hi: 'क्षेत्र', mr: 'क्षेत्र' },
  visit: { en: 'Visit', hi: 'विज़िट', mr: 'भेट' },
  visits: { en: 'Visits', hi: 'विज़िट', mr: 'भेटी' },
};
export type Terms = (key: string, language: string) => string;
const shipped: Terms = (key, language) => (SHIPPED_TERMS[key] as Texts)[language]!;

/** Inside an English text a word is written small ("Planned site visits"); abbreviations stay ("Open RFQs"). */
const inside = (word: string, language: string): string =>
  language === 'en' ? word.replace(/(?<!\p{L})\p{Lu}(?=\p{Ll})/gu, (x) => x.toLowerCase()) : word;
const WORD = /\{\{term\.(\w+)\}\}/g;
const fill = (text: string, language: string, terms: Terms): string =>
  text.replace(WORD, (_, key: string, at: number) => {
    const word = terms(key, language);
    return at === 0 ? word : inside(word, language);
  });

/** The text as it is stored and shown while nobody renamed anything. */
export const plainText = (t: TermText): TermText => ({
  en: fill(t.en, 'en', shipped),
  hi: fill(t.hi, 'hi', shipped),
  mr: fill(t.mr, 'mr', shipped),
});

type Labels = Readonly<Partial<Record<string, string>>> | null | undefined;
/**
 * THE order for a word, everywhere (P11-B225; the phone has the same): the organization's own word wins, also the one it
 * wrote only in English, over the platform's word in the language. An empty text is no word.
 */
export const wordOf = (own: Labels, platform: Labels, language: string): string | undefined =>
  own?.[language] || own?.en || platform?.[language] || platform?.en || undefined;

/** The same in every language one of the two knows: what is shown, never what is stored. */
export const wordsOf = (own: Labels, platform: Labels): Texts =>
  Object.fromEntries(
    [...new Set([...Object.keys(platform ?? {}), ...Object.keys(own ?? {})])].flatMap((l) => {
      const word = wordOf(own, platform, l);
      return word ? [[l, word]] : [];
    }),
  );

/** The words of the organization in a language. */
export async function termsOf(tx: Tx): Promise<Terms> {
  const key = { in: Object.keys(SHIPPED_TERMS) };
  const select = { key: true, labels: true } as const;
  const base = await tx.terminologyTerm.findMany({ where: { key }, select });
  const own = await tx.tenantTerminology.findMany({ where: { key, deletedAt: null }, select });
  const of = (rows: typeof base) => new Map(rows.map((r) => [r.key, (r.labels ?? {}) as Texts]));
  const [b, o] = [of(base), of(own)];
  return (k, l) => wordOf(o.get(k), b.get(k), l) ?? shipped(k, l);
}

/**
 * Stored labels with the words of the organization. Only a text that is still the one of the platform changes, each
 * language for itself: what an organization wrote stays exactly as it is.
 */
export function withTerms(stored: Texts, text: TermText | undefined, terms: Terms): Texts {
  if (!text) return stored;
  const plain: Texts = plainText(text);
  return Object.fromEntries(
    Object.entries(stored).map(([l, x]) => [l, x === plain[l] ? fill((text as Texts)[l]!, l, terms) : x]),
  );
}

/**
 * A title with the organization's words as it writes them ("Planned vs Actual Doctor Calls"), from the first of `texts`
 * with a word that is another one in this language; null = no such word, the stored title stays. So a stored title may
 * use a word of its own for the platform's ("संघ कामगिरी" for the term "टीम").
 */
export function renamedTitle(texts: readonly TermText[], language: string, terms: Terms): string | null {
  const l = language in SHIPPED_TERMS.visit! ? language : 'en';
  for (const t of texts) {
    const text = (t as Texts)[l]!;
    if ([...text.matchAll(WORD)].some(([, key]) => terms(key!, l) !== shipped(key!, l)))
      return text.replace(WORD, (_, key: string) => terms(key, l));
  }
  return null;
}

/**
 * Labels as a screen sends them back that showed `withTerms`. A text nobody changed is stored as before, so saving the
 * form does not turn today's word into a text of the organization.
 */
export function withoutTerms(sent: Texts, stored: Texts, text: TermText | undefined, terms: Terms): Texts {
  const shown = withTerms(stored, text, terms);
  return Object.fromEntries(Object.entries(sent).map(([l, x]) => [l, x === shown[l] ? stored[l]! : x]));
}
