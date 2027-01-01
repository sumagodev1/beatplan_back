import { describe, expect, it } from 'vitest';
import { TERM_CATALOGUE } from '../../prisma/seed-masters.js';
import { STANDARD_REPORTS } from '../../prisma/seed-reports.js';
import {
  plainText,
  renamedTitle,
  SHIPPED_TERMS,
  type Terms,
  type TermText,
  withoutTerms,
  withTerms,
} from '../masters/term-text.js';
import { KPI_CATALOGUE } from '../planning/planning-defaults.js';
import { SYSTEM_VIEWS } from './builder/system-views.js';
import { DASHBOARD_TEMPLATES } from './dashboards/defaults.js';
import {
  CARD_TERM_LABELS,
  DASHBOARD_TERM_LABELS,
  KPI_TERM_LABELS,
  REPORT_TERM_LABELS,
  titleTermLabels,
} from './term-labels.js';
import { WIDGET_CATALOGUE } from './widgets/catalogue.js';

type Entry = [name: string, labels: Record<string, string>, text: TermText | undefined];
const shipped: Entry[] = [
  ...KPI_CATALOGUE.map((k): Entry => [k.code, k.labels, KPI_TERM_LABELS.get(k.code)]),
  ...Object.entries(WIDGET_CATALOGUE).map(([k, e]): Entry => [k, e.labels, CARD_TERM_LABELS[k as 'coverage']]),
  ...DASHBOARD_TEMPLATES.map((t): Entry => [t.key, t.labels, DASHBOARD_TERM_LABELS.get(t.key)]),
  ...DASHBOARD_TEMPLATES.flatMap((t) =>
    t.widgets.flatMap((w): Entry[] => {
      if (!w.labels) return [];
      const text = titleTermLabels(t.key, w.widget);
      // two cards of a kind on one dashboard: the text says which of them is meant
      const mine = text && plainText(text).en === w.labels.en ? text : undefined;
      return [[`${t.key}.${w.widget}.${w.labels.en}`, w.labels, mine]];
    }),
  ),
];
const renamed: Record<string, string> = { visit: 'Doctor Call', visits: 'Doctor Calls', customers: 'HCPs' };
const terms: Terms = (key, l) => (l === 'en' && renamed[key]) || SHIPPED_TERMS[key]![l as 'en'];

describe('names of KPIs and cards with the words of the organization (P11-K73)', () => {
  it('the words are those of the platform catalogue', () => {
    const catalogue = new Map(TERM_CATALOGUE.map((t) => [t.key, t.labels]));
    for (const [key, labels] of Object.entries(SHIPPED_TERMS)) expect(labels, key).toEqual(catalogue.get(key));
  });

  it('every text without a renamed word is the stored default, and none names something that is not shipped', () => {
    for (const [name, labels, text] of shipped) if (text) expect(plainText(text), name).toEqual(labels);
    const used = shipped.filter(([, , text]) => text).length;
    expect(used).toBe(KPI_TERM_LABELS.size + Object.keys(CARD_TERM_LABELS).length + DASHBOARD_TERM_LABELS.size + 3);
  });

  it('no English default with such a word was forgotten', () => {
    const words = Object.values(SHIPPED_TERMS).map((t) => t.en.toLowerCase());
    const forgotten = shipped.filter(
      ([, labels, text]) =>
        !text &&
        labels
          .en!.toLowerCase()
          .split(/\W+/)
          .some((x) => words.includes(x)),
    );
    expect(forgotten.map(([name]) => name)).toEqual([]);
  });

  it('a renamed word: first as it is written, inside small, abbreviations stay; no braces in any language', () => {
    const name = (code: string) => {
      const k = KPI_CATALOGUE.find((x) => x.code === code)!;
      return withTerms(k.labels, KPI_TERM_LABELS.get(code), terms);
    };
    expect(name('planned_visits')).toEqual({ en: 'Planned doctor calls', hi: 'नियोजित विज़िट', mr: 'नियोजित भेटी' });
    expect(name('visit_adherence_pct').en).toBe('Doctor Call adherence %');
    expect(name('new_customers').en).toBe('New HCPs');
    for (const [, labels, text] of shipped)
      expect(Object.values(withTerms(labels, text, terms)).join()).not.toMatch(/[{}]/);
  });

  it('a text of the organization stays as it is, each language for itself', () => {
    const text = KPI_TERM_LABELS.get('planned_visits');
    const own = { en: 'Visits in the plan', hi: 'नियोजित विज़िट', mr: 'नियोजित भेटी' };
    const hindi: Terms = (key, l) => (l === 'hi' ? 'मुलाकातें' : terms(key, l));
    expect(withTerms(own, text, hindi)).toEqual({ en: 'Visits in the plan', hi: 'नियोजित मुलाकातें', mr: 'नियोजित भेटी' });
    expect(withTerms(own, undefined, terms)).toBe(own);
  });

  it('a form that is saved as it was shown changes nothing; a new text is kept', () => {
    const stored = KPI_CATALOGUE.find((k) => k.code === 'planned_visits')!.labels;
    const text = KPI_TERM_LABELS.get('planned_visits');
    const shown = withTerms(stored, text, terms);
    expect(withoutTerms(shown, stored, text, terms)).toEqual(stored);
    expect(withoutTerms({ ...shown, en: 'Calls to make' }, stored, text, terms)).toEqual({
      ...stored,
      en: 'Calls to make',
    });
  });
});

describe('names of reports and supplied views with the words of the organization (P11-B222)', () => {
  const LANGUAGES = ['en', 'hi', 'mr'] as const;
  const named = [
    ...STANDARD_REPORTS.map((r) => ({
      name: r.code,
      labels: r.labels,
      term: r.term,
      texts: REPORT_TERM_LABELS.get(r.code),
    })),
    ...SYSTEM_VIEWS.map((v) => ({ name: v.key, labels: v.labels, term: null, texts: v.term && [v.term] })),
  ];
  const title = (code: string, l: string, words: Record<string, string>) =>
    renamedTitle(REPORT_TERM_LABELS.get(code)!, l, (key, lang) => words[key] ?? SHIPPED_TERMS[key]![lang as 'en']);

  /** Texts that are on purpose not the delivered name around the word: "missed" would bend with its gender. */
  const OTHER_TEXT = ['RPT-11 hi', 'RPT-11 mr'];

  it('each text is the delivered name around the word, in each language', () => {
    const others: string[] = [];
    expect([...REPORT_TERM_LABELS.keys()].filter((c) => !STANDARD_REPORTS.some((r) => r.code === c))).toEqual([]);
    for (const { name, labels, term, texts } of named)
      for (const text of texts ?? []) {
        // one or the other: `term` would replace the whole name
        expect(term ?? null, name).toBeNull();
        expect(plainText(text).en.toLowerCase(), name).toBe(labels.en.toLowerCase());
        for (const l of LANGUAGES) {
          const [before, after] = text[l].split(/\{\{term\.\w+\}\}/);
          if (!labels[l]!.startsWith(before!) || !labels[l]!.endsWith(after!)) others.push(`${name} ${l}`);
        }
      }
    expect(others).toEqual(OTHER_TEXT);
  });

  it('no name with such a word was forgotten', () => {
    const words = Object.values(SHIPPED_TERMS).map((t) => t.en.toLowerCase());
    const forgotten = named.filter(
      ({ labels, term, texts }) =>
        !texts && !term && words.some((w) => ` ${labels.en.toLowerCase()} `.includes(` ${w} `)),
    );
    expect(forgotten.map((x) => x.name)).toEqual([]);
  });

  it('only a word that is another one changes a name; the plan goes before the beat inside it', () => {
    for (const code of REPORT_TERM_LABELS.keys()) for (const l of LANGUAGES) expect(title(code, l, {})).toBeNull();
    expect(title('RPT-08', 'en', { beat: 'Route' })).toBe('Route Plan Adherence');
    expect(title('RPT-08', 'en', { beat: 'Route', beat_plan: 'Journey Plan' })).toBe('Journey Plan Adherence');
    expect(title('RPT-09', 'en', { visits: 'Doctor Calls' })).toBe('Planned vs Actual Doctor Calls');
    expect(title('RPT-16', 'mr', { team: 'पथक' })).toBe('पथक कामगिरी');
    expect(title('RPT-11', 'hi', { visits: 'जॉब' })).toBe('छूटा हुआ काम (जॉब)');
    expect(title('RPT-11', 'mr', { visits: 'जॉब' })).toBe('चुकलेले काम (जॉब)');
    expect(title('RPT-11', 'en', { visits: 'Jobs' })).toBe('Missed Jobs');
    // a language of the organization without texts of its own reads the English one
    expect(title('RPT-10', 'gu', { customer: 'Outlet' })).toBe('Outlet Coverage');
  });
});
