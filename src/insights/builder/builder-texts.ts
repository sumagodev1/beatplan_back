import { wordOf } from '../../masters/term-text.js';
import type { Tx } from '../../prisma/prisma.service.js';
import type { Labels } from '../reports/report-types.js';
import type { DatasetDef, FieldDef } from './builder-types.js';

type Partial_ = Partial<Labels> | Record<string, string> | null | undefined;
const pick = (l: Partial_, language: string): string =>
  (l && ((l as Record<string, string | undefined>)[language] || (l as Record<string, string | undefined>).en)) || '';

/**
 * Texts of the builder in one language: the organization's own words first (terminology, master values, the states of
 * its workflows), then the platform's (§5.2: labels with the organization's terms).
 */
export class BuilderTexts {
  private constructor(
    readonly language: string,
    private readonly terms: ReadonlyMap<string, Partial_>,
    private readonly lists: ReadonlyMap<string, ReadonlyMap<string, string>>,
    private readonly states: ReadonlyMap<string, ReadonlyMap<string, string>>,
  ) {}

  static async load(tx: Tx, language: string, datasets: readonly DatasetDef[]): Promise<BuilderTexts> {
    const fields = datasets.flatMap((d) => d.fields);
    const terms = [...new Set([...datasets.map((d) => d.term), ...fields.map((f) => f.term)])].filter(
      (k): k is string => !!k,
    );
    const lists = [...new Set(fields.flatMap((f) => (f.list ? [f.list] : [])).concat('ageing_bucket'))];
    const flows = [...new Set(fields.flatMap((f) => (f.workflow ? [f.workflow] : [])))];
    const [own, values, defs] = await Promise.all([
      terms.length
        ? tx.tenantTerminology.findMany({
            where: { key: { in: terms }, deletedAt: null },
            select: { key: true, labels: true },
          })
        : [],
      tx.$queryRaw<{ list: string; code: string; labels: Partial_ }[]>`
        SELECT l.key AS list, v.code, v.labels FROM master_values v JOIN master_lists l ON l.id = v.list_id
         WHERE l.key = ANY(${lists}::text[]) AND l.deleted_at IS NULL AND v.deleted_at IS NULL
         ORDER BY l.key, v.sort_order, v.code`,
      flows.length
        ? tx.$queryRaw<{ key: string; definition: { states?: { code: string; labels?: Partial_ }[] } }[]>`
            SELECT DISTINCT ON (w.key) w.key, w.definition FROM workflow_definitions w
             WHERE w.key = ANY(${flows}::text[]) AND w.is_published ORDER BY w.key, w.version DESC`
        : [],
    ]);
    const byList = new Map<string, Map<string, string>>();
    for (const v of values) {
      const m = byList.get(v.list) ?? new Map<string, string>();
      m.set(v.code, pick(v.labels, language) || v.code);
      byList.set(v.list, m);
    }
    const byFlow = new Map(
      defs.map((d) => [
        d.key,
        new Map((d.definition?.states ?? []).map((s) => [s.code, pick(s.labels, language) || s.code])),
      ]),
    );
    return new BuilderTexts(language, new Map(own.map((t) => [t.key, t.labels as Partial_])), byList, byFlow);
  }

  text(l: Labels, term?: string | null): string {
    const own = term ? this.terms.get(term) : undefined;
    return wordOf(own, l, this.language) ?? '';
  }

  /** Codes of a status or master field with their texts, in the order to show. */
  values(f: Pick<FieldDef, 'list' | 'workflow' | 'values'>): ReadonlyMap<string, string> {
    if (f.list) return this.lists.get(f.list) ?? new Map<string, string>();
    if (f.workflow) return this.states.get(f.workflow) ?? new Map<string, string>();
    return new Map((f.values ?? []).map((v) => [v.code, this.text(v.labels)]));
  }
}
