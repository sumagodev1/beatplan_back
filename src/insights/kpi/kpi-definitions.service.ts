import { queueNewDynKeys } from '../facts/dyn-keys.js';
import { Injectable } from '@nestjs/common';
import type { z } from 'zod';
import { AuditService } from '../../common/audit/audit.service.js';
import { addMonths, dateToDay, dayToDate, type IsoDay, todayIn } from '../../common/dates.js';
import type { AuthContext } from '../../common/decorators/auth-context.js';
import { AppError, type FieldIssue, invalid } from '../../common/errors/app-error.js';
import type {
  KpiDefinitionCreateRequest,
  KpiDefinitionUpdateRequest,
  KpiPreviewRequest,
} from '../../contracts/insights.js';
import type { Prisma } from '../../generated/prisma/client.js';
import { ORG_SETTINGS_DEFAULTS } from '../../org-setup/org-defaults.js';
import { termsOf, withoutTerms, withTerms } from '../../masters/term-text.js';
import { KPI_CATALOGUE } from '../../planning/planning-defaults.js';
import { masterValues } from '../../planning/planning-masters.js';
import { PrismaService, type Tx } from '../../prisma/prisma.service.js';
import { KPI_TERM_LABELS } from '../term-labels.js';
import type { EffectiveAuthz } from '../../rbac/authz.service.js';
import {
  defaultScale,
  derive,
  formulaIssues,
  isDynMeasure,
  type KpiFormula,
  kpiAccess,
  MAX_PARTS,
  MEASURES,
  ownMeasures,
  readFormula,
  sameFormula,
  standardIssues,
  thresholdIssues,
  WEIGHT_LIMIT,
} from './catalogue.js';
import {
  derivedOn,
  dynMeasuresOf,
  formulasOn,
  type KpiVersionView,
  liveVersions,
  type LoadedKpi,
  peersOf,
  readMeta,
  textIn,
  versionOn,
} from './definitions.js';
import { likeText } from '../../common/like.js';

/** Own KPIs per organization, switched-off ones included (a definition is never deleted, its history stays). */
export const MAX_OWN_KPIS = 50;
/** `restateFrom` may go back this many months (§2.3); the facts are kept longer (P11-C23). */
export const RESTATE_MONTHS = 13;

const SEED = new Map(KPI_CATALOGUE.map((k) => [k.code, k]));
/** A new KPI that is only previewed; no saved KPI can have this code. */
const PREVIEW_CODE = 'preview';
const FIRST_DAY: IsoDay = '0001-01-01';
const NUMERIC_FIELDS = ['number', 'decimal', 'currency', 'rating', 'calculated'];
type FormulaInput = NonNullable<z.output<typeof KpiDefinitionUpdateRequest>['formula']>;
const AGGREGATION: Record<KpiFormula['kind'], string> = {
  SUM: 'SUM',
  RATIO: 'RATIO',
  COMPOSITE: 'RATIO',
  TARGET: 'RATIO',
};

/**
 * KPI definitions of an organization (PHASE11_CONTRACT §2.3): versioned formulas over the measure catalogue. View keys,
 * modules and `frozenAtClosure` are derived on every read, so neither a client nor a stored row can set them. Every
 * write takes one lock per organization, because a definition is checked against the others (components, limits, use).
 */
@Injectable()
export class KpiDefinitionsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
  ) {}

  // ───────────────────────────── reads used by the engine (B3b, B4a) ─────────────────────────────

  /** All KPIs with every version, in display order. */
  async load(tx: Tx): Promise<LoadedKpi[]> {
    const [rows, versions] = [
      await tx.kpiDefinition.findMany({ orderBy: [{ sortOrder: 'asc' }, { code: 'asc' }] }),
      await tx.kpiVersion.findMany({ orderBy: { version: 'asc' } }),
    ];
    const byKpi = new Map<string, KpiVersionView[]>();
    for (const v of versions) {
      const list = byKpi.get(v.kpiId) ?? [];
      list.push({
        version: v.version,
        effectiveFrom: v.effectiveFrom ? dateToDay(v.effectiveFrom) : null,
        formula: readFormula(v.definition),
        ...readMeta(v.definition),
        changeNote: v.changeNote,
        actorUserId: v.actorUserId,
        createdAt: v.createdAt,
      });
      byKpi.set(v.kpiId, list);
    }
    const terms = await termsOf(tx);
    return rows.map((r) => ({
      id: r.id,
      code: r.code,
      labels: withTerms((r.labels ?? {}) as Record<string, string>, KPI_TERM_LABELS.get(r.code), terms),
      storedLabels: (r.labels ?? {}) as Record<string, string>,
      unit: r.unit,
      aggregation: r.aggregation,
      active: r.active,
      sortOrder: r.sortOrder,
      version: r.version,
      definition: (r.definition ?? {}) as Record<string, unknown>,
      versions: byKpi.get(r.id) ?? [],
    }));
  }

  /** `field:` / `outcome:` measures the daily facts must hold for this organization. */
  async dynMeasures(tx: Tx): Promise<string[]> {
    return dynMeasuresOf(await this.load(tx));
  }

  private async today(tx: Tx, tenantId: string): Promise<IsoDay> {
    const t = await tx.tenant.findUniqueOrThrow({ where: { id: tenantId }, select: { timezone: true } });
    return todayIn(t.timezone);
  }

  // ───────────────────────────── views ─────────────────────────────

  private view(k: LoadedKpi, all: LoadedKpi[], today: IsoDay, types: ReadonlyMap<string, string[]>) {
    const formula = readFormula(k.definition);
    const meta = readMeta(k.definition);
    const last = [...k.versions].reverse().find((v) => v.formula);
    // a COMPOSITE is described with the components as they are saved now
    const d = derive(formula, new Map(all.map((x) => [x.code, readFormula(x.definition)])));
    return {
      id: k.id,
      code: k.code,
      labels: k.labels,
      unit: k.unit,
      aggregation: k.aggregation,
      definition: k.definition,
      active: k.active,
      version: k.version,
      formula,
      needsDefinition: !formula,
      definitionVersion: last?.version ?? null,
      versionInForce: versionOn(k.versions, today)?.version ?? null,
      effectiveFrom: last?.effectiveFrom ?? null,
      direction: meta.direction,
      thresholds: meta.thresholds,
      sortOrder: k.sortOrder,
      targetTypes: types.get(k.code) ?? [],
      standard: SEED.has(k.code),
      ...d,
    };
  }

  async list(auth: AuthContext) {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const all = await this.load(tx);
      const today = await this.today(tx, auth.tenantId);
      const types = await this.targetTypes(tx);
      return all.map((k) => this.view(k, all, today, types));
    });
  }

  async versions(auth: AuthContext, code: string) {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const k = (await this.load(tx)).find((x) => x.code === code);
      if (!k) throw new AppError('NOT_FOUND', 'KPI not found');
      const now = versionOn(k.versions, await this.today(tx, auth.tenantId));
      const ids = [...new Set(k.versions.map((v) => v.actorUserId).filter((x): x is string => !!x))];
      const names = new Map(
        (await tx.user.findMany({ where: { id: { in: ids } }, select: { id: true, name: true } })).map((u) => [
          u.id,
          u.name,
        ]),
      );
      return [...k.versions].reverse().map((v) => ({
        version: v.version,
        effectiveFrom: v.effectiveFrom,
        inForce: v === now,
        formula: v.formula,
        direction: v.direction,
        thresholds: v.thresholds,
        changeNote: v.changeNote,
        release: v.release,
        actor: v.actorUserId ? { id: v.actorUserId, name: names.get(v.actorUserId) ?? '' } : null,
        createdAt: v.createdAt.toISOString(),
      }));
    });
  }

  /** What an own KPI can be built from: the measure catalogue + the organization's own fields and outcomes. */
  async measures(auth: AuthContext, modules: ReadonlySet<string>) {
    return this.prisma.withTenant(auth.tenantId, async (tx) => ({
      measures: MEASURES.filter((x) => x.grain !== 'TARGET').map((x) => ({
        key: x.key,
        labels: x.labels,
        grain: x.grain as 'DAY' | 'PERIOD',
        type: x.type,
        requires: x.requires,
        module: x.module,
        available: modules.has(x.module),
        frozen: x.frozen,
      })),
      dynamic: await this.dynCatalogue(tx),
      limits: {
        maxOwnKpis: MAX_OWN_KPIS,
        ownKpis: await tx.kpiDefinition.count({ where: { code: { startsWith: likeText('x_') } } }),
        maxParts: MAX_PARTS,
        weight: WEIGHT_LIMIT,
      },
    }));
  }

  /** Active KPIs the viewer may ask for; `own` = only about themselves (no view key needed, the module is). */
  async visible(auth: AuthContext, authz: EffectiveAuthz, modules: ReadonlySet<string>, own: boolean) {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const all = await this.load(tx);
      const today = await this.today(tx, auth.tenantId);
      const formulas = formulasOn(all, today);
      const language = await this.languageOf(tx, auth);
      const items = [];
      const omitted: { code: string; reason: 'MODULE' | 'PERMISSION' }[] = [];
      for (const k of all) {
        const v = k.active ? versionOn(k.versions, today) : null;
        if (!v?.formula) continue; // switched off or waiting to be defined again: in no answer (§2.5)
        const a = kpiAccess(v.formula, formulas, { permissions: authz.permissions, modules, own });
        if (!a.allowed) omitted.push({ code: k.code, reason: a.reason });
        else {
          const d = derivedOn(k, all, today);
          items.push({
            code: k.code,
            labels: k.labels,
            label: textIn(k.labels, language, k.code),
            unit: k.unit,
            direction: v.direction,
            thresholds: v.thresholds,
            version: v.version,
            frozenAtClosure: d.frozenAtClosure,
            period: d.period,
          });
        }
      }
      return { items, omitted };
    });
  }

  /** The person's language, else the organization's. */
  private async languageOf(tx: Tx, auth: AuthContext): Promise<string> {
    const u = await tx.user.findUnique({ where: { id: auth.userId }, select: { language: true } });
    if (u?.language) return u.language;
    const s = await tx.orgSettings.findUnique({
      where: { tenantId: auth.tenantId },
      select: { defaultLanguage: true },
    });
    return s?.defaultLanguage ?? ORG_SETTINGS_DEFAULTS.defaultLanguage;
  }

  /**
   * A definition that is not saved (preview), checked like a saved one, as if it had always been in force. `code` = the
   * KPI that is being changed; it keeps its unit.
   */
  async draft(tx: Tx, all: LoadedKpi[], today: IsoDay, input: z.output<typeof KpiPreviewRequest>): Promise<LoadedKpi> {
    const k = input.code ? all.find((x) => x.code === input.code) : undefined;
    if (input.code && !k) throw new AppError('NOT_FOUND', 'KPI not found');
    const unit = k?.unit ?? input.unit;
    if (!unit) throw invalid('Choose the unit', [{ path: 'unit', code: 'REQUIRED' }]);
    if (k && input.unit && input.unit !== k.unit)
      throw invalid('The unit of a KPI cannot be changed', [{ path: 'unit', code: 'NOT_ALLOWED' }]);
    const code = k?.code ?? PREVIEW_CODE;
    const formula = await this.checked(tx, input.formula, {
      code,
      unit,
      all,
      start: today,
      current: k ? [versionOn(k.versions, today)?.formula ?? null, readFormula(k.definition)] : [],
    });
    const issues = thresholdIssues(input.thresholds, input.direction);
    if (issues.length) throw invalid('The definition is not valid', issues);
    return {
      id: k?.id ?? '',
      code,
      labels: k?.labels ?? {},
      storedLabels: k?.storedLabels ?? {},
      unit,
      aggregation: AGGREGATION[formula.kind],
      active: true,
      sortOrder: k?.sortOrder ?? 0,
      version: k?.version ?? 0,
      definition: {},
      versions: [
        {
          version: (k?.versions.at(-1)?.version ?? 0) + 1,
          effectiveFrom: FIRST_DAY,
          formula,
          direction: input.direction,
          thresholds: input.thresholds ?? null,
          plannedSource: null,
          changeNote: null,
          release: null,
          actorUserId: null,
          createdAt: new Date(0),
        },
      ],
    };
  }

  /** Numeric top-level fields of the published visit forms and the visit outcomes (labels = organization data). */
  private async dynCatalogue(tx: Tx) {
    const fields = await tx.$queryRaw<{ key: string; labels: unknown }[]>`
      SELECT DISTINCT ON (f ->> 'key') f ->> 'key' AS key, f -> 'labels' AS labels
        FROM form_definitions d
        JOIN form_versions v ON v.form_id = d.id AND v.version = d.published_version
             , jsonb_array_elements(CASE WHEN jsonb_typeof(v.schema -> 'fields') = 'array' THEN v.schema -> 'fields'
                                         ELSE '[]'::jsonb END) f
       WHERE (d.purpose = 'visit' OR d.entity_key = 'visit') AND f ->> 'type' = ANY(${NUMERIC_FIELDS}::text[])
       ORDER BY f ->> 'key', d.key`;
    const labels = (v: unknown, fallback: string) =>
      (v && typeof v === 'object' && Object.keys(v).length ? v : { en: fallback }) as Record<string, string>;
    return [
      ...fields.map((f) => ({ key: `field:${f.key}`, labels: labels(f.labels, f.key), source: 'FIELD' as const })),
      ...[...(await masterValues(tx, 'visit_outcome')).values()].map((o) => ({
        key: `outcome:${o.code}`,
        labels: labels(o.labels, o.code),
        source: 'OUTCOME' as const,
      })),
    ].filter((x) => isDynMeasure(x.key));
  }

  // ───────────────────────────── writes ─────────────────────────────

  private async locked(tx: Tx, tenantId: string): Promise<LoadedKpi[]> {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`kpi-definitions:${tenantId}`}, 0))`;
    return this.load(tx);
  }

  /**
   * Checks a formula of a request that applies from `start` on; `current` = the ones the same KPI has (its own fields stay
   * allowed).
   */
  private async checked(
    tx: Tx,
    input: FormulaInput,
    o: { code: string; unit: string; all: LoadedKpi[]; start: IsoDay; current: (KpiFormula | null)[] },
  ): Promise<KpiFormula> {
    const f: KpiFormula = { ...input, scale: input.scale ?? defaultScale(input.kind, o.unit) };
    const seed = SEED.get(o.code);
    const reference = [seed?.formula, ...o.current];
    // a target figure may be sent back unchanged with the rest of the form
    if (f.kind === 'TARGET' && reference.some((r) => sameFormula(r ?? null, f))) return f;
    const dynKnown = new Set((await this.dynCatalogue(tx)).map((x) => x.key));
    // what the KPI reads today, or read when it was delivered, stays allowed ("back to the standard")
    for (const r of reference) for (const k of r ? ownMeasures(r) : []) if (isDynMeasure(k)) dynKnown.add(k);
    const issues: FieldIssue[] = formulaIssues(f, {
      code: o.code,
      unit: o.unit,
      peers: peersOf(o.all, o.start),
      dynKnown,
    });
    if (!issues.length && seed) issues.push(...standardIssues(f, reference));
    if (issues.length) throw invalid('The formula is not valid', issues);
    return f;
  }

  async create(auth: AuthContext, input: z.output<typeof KpiDefinitionCreateRequest>) {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const all = await this.locked(tx, auth.tenantId);
      const today = await this.today(tx, auth.tenantId);
      if (all.some((k) => k.code === input.code))
        throw new AppError('DUPLICATE', 'A KPI with this code already exists', { code: input.code });
      if (all.filter((k) => k.code.startsWith('x_')).length >= MAX_OWN_KPIS)
        throw new AppError('CONFLICT', 'The number of own KPIs is used up', {
          reason: 'LIMIT_REACHED',
          max: MAX_OWN_KPIS,
        });
      const start = input.effectiveFrom ?? today;
      if (start < today) throw past('effectiveFrom', today);
      const formula = await this.checked(tx, input.formula, {
        code: input.code,
        unit: input.unit,
        all,
        start,
        current: [],
      });
      const issues = thresholdIssues(input.thresholds, input.direction);
      if (issues.length) throw invalid('The definition is not valid', issues);
      const definition = {
        formula,
        direction: input.direction,
        ...(input.thresholds ? { thresholds: input.thresholds } : {}),
      };
      const aggregation = AGGREGATION[formula.kind];
      const row = await tx.kpiDefinition.create({
        data: {
          tenantId: auth.tenantId,
          code: input.code,
          labels: input.labels,
          unit: input.unit,
          aggregation,
          definition: definition,
          active: input.active,
          sortOrder: input.sortOrder ?? Math.max(0, ...all.map((k) => k.sortOrder)) + 10,
        },
      });
      await this.writeVersion(
        tx,
        auth,
        row.id,
        1,
        { unit: input.unit, aggregation, ...definition },
        start,
        input.reason,
      );
      await this.audit.record(tx, {
        tenantId: auth.tenantId,
        actorUserId: auth.userId,
        action: 'kpi.definition_created',
        entity: 'kpi_definition',
        entityId: row.id,
        after: { code: input.code, labels: input.labels, unit: input.unit, active: input.active, ...definition },
        reason: input.reason,
        metadata: { code: input.code, effectiveFrom: start },
      });
      // §2.3 (v2.2): days without a key the definitions need now are queued in this transaction
      await queueNewDynKeys(tx, auth.tenantId, dynMeasuresOf(await this.load(tx)));
      return this.one(tx, input.code, today);
    });
  }

  async update(auth: AuthContext, code: string, input: z.output<typeof KpiDefinitionUpdateRequest>) {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const all = await this.locked(tx, auth.tenantId);
      const today = await this.today(tx, auth.tenantId);
      const k = all.find((x) => x.code === code);
      if (!k) throw new AppError('NOT_FOUND', 'KPI not found');
      if (k.version !== input.version)
        throw new AppError('CONFLICT', 'The KPI was changed by someone else. Reload and try again.', {
          reason: 'VERSION_CONFLICT',
          currentVersion: k.version,
        });
      const start = this.startDay(input, today);
      const saved = readFormula(k.definition);
      // What the request leaves out stays as it is on the new first day. The last saved version is no base: it may
      // start later, and saving a threshold today must not bring its formula forward.
      const base = versionOn(k.versions, start);
      const now = versionOn(k.versions, today);
      const restated = !!input.restateFrom;
      if (restated) this.assertNoSilentReturn(input, base, now);
      const formula = input.formula
        ? await this.checked(tx, input.formula, {
            code,
            unit: k.unit,
            all,
            start,
            current: [base?.formula ?? null, now?.formula ?? null, saved],
          })
        : (base?.formula ?? null);
      const direction = input.direction ?? (base ?? readMeta(k.definition)).direction;
      const thresholds = input.thresholds === undefined ? (base?.thresholds ?? null) : input.thresholds;

      const redefined =
        !!formula &&
        (!sameFormula(formula, base?.formula ?? null) ||
          direction !== base?.direction ||
          JSON.stringify(thresholds) !== JSON.stringify(base.thresholds));
      const waiting = liveVersions(k.versions, today).filter(
        (v) => v.effectiveFrom! > today && v.effectiveFrom! > start,
      );
      // `replaceScheduled` alone takes a scheduled change back: today's definition is saved again without an end
      const cancels = !!input.replaceScheduled && waiting.length > 0;
      const writes = redefined || restated || cancels;
      if (input.effectiveFrom && !writes)
        throw invalid('Nothing changes on this day', [{ path: 'effectiveFrom', code: 'NOTHING_TO_CHANGE' }]);
      // The scheduled change has begun meanwhile (or never was): there is nothing to take back, and an answer of 200
      // would say that it is gone.
      if (input.replaceScheduled && !writes)
        throw invalid('No scheduled change is waiting', [{ path: 'replaceScheduled', code: 'NOTHING_TO_CHANGE' }]);
      if (restated && !formula)
        throw invalid('Please define this figure again', [{ path: 'formula', code: 'REQUIRED' }]);
      if (writes && waiting.length && !input.replaceScheduled)
        throw new AppError('CONFLICT', 'A saved change of this KPI starts later and would be lost', {
          reason: 'SCHEDULED_CHANGE',
          version: waiting[0]!.version,
          effectiveFrom: waiting[0]!.effectiveFrom,
        });
      const issues = writes ? thresholdIssues(thresholds, direction) : [];
      if (issues.length) throw invalid('The definition is not valid', issues);

      const active = input.active ?? k.active;
      if (active && !formula) throw invalid('Please define this figure again', [{ path: 'formula', code: 'REQUIRED' }]);
      if (active && !k.active) {
        // every version that applies from today on, with the one being saved
        const kept = liveVersions(k.versions, today).filter((v) => !writes || v.effectiveFrom! < start);
        const parts = [...kept.map((v) => v.formula), writes ? formula : null].flatMap((f) =>
          Object.keys(f?.components ?? {}),
        );
        const off = [...new Set(parts)].filter((c) => !all.some((x) => x.code === c && x.active));
        if (off.length)
          throw invalid(
            'A component is switched off',
            off.map((c) => ({ path: `formula.components.${c}`, code: 'INACTIVE' })),
          );
      }
      if (!active && k.active) await this.assertUnused(tx, code, all, today);
      if (writes && formula!.kind !== 'RATIO') this.assertNoComponent(code, all, start < today ? start : today);

      const version = k.version + 1;
      // the Phase 8 keys (source, field, …) stay as they were: today's engine reads them until B4a
      const definition: Record<string, unknown> = { ...k.definition };
      if (writes) {
        Object.assign(definition, { formula, direction });
        if (thresholds) definition.thresholds = thresholds;
        else delete definition.thresholds;
      }
      const labels = input.labels
        ? withoutTerms(input.labels, k.storedLabels, KPI_TERM_LABELS.get(code), await termsOf(tx))
        : k.storedLabels;
      const sortOrder = input.sortOrder ?? k.sortOrder;
      const aggregation = SEED.has(code) || !writes ? k.aggregation : AGGREGATION[formula!.kind];
      await tx.kpiDefinition.update({
        where: { tenantId_code: { tenantId: auth.tenantId, code } },
        data: {
          labels,
          active,
          sortOrder,
          aggregation,
          version,
          definition: definition as Prisma.InputJsonValue,
          updatedAt: new Date(),
        },
      });
      if (writes)
        await this.writeVersion(
          tx,
          auth,
          k.id,
          version,
          { unit: k.unit, aggregation, ...definition },
          start,
          input.reason,
        );
      const shown = (x: Record<string, unknown>) => ({
        formula: x.formula ?? null,
        direction: x.direction ?? 'NONE',
        thresholds: x.thresholds ?? null,
      });
      await this.audit.record(tx, {
        tenantId: auth.tenantId,
        actorUserId: auth.userId,
        action: restated ? 'kpi.definition_restated' : 'kpi.definition_updated',
        entity: 'kpi_definition',
        entityId: k.id,
        before: { labels: k.storedLabels, active: k.active, sortOrder: k.sortOrder, ...shown(k.definition) },
        after: { labels, active, sortOrder, ...shown(definition) },
        reason: input.reason,
        metadata: {
          code,
          ...(writes ? { version, effectiveFrom: start } : {}),
          ...(writes && waiting.length
            ? { replacedScheduled: waiting.map((v) => ({ version: v.version, effectiveFrom: v.effectiveFrom })) }
            : {}),
        },
      });
      await queueNewDynKeys(tx, auth.tenantId, dynMeasuresOf(await this.load(tx)));
      return this.one(tx, code, today);
    });
  }

  private async one(tx: Tx, code: string, today: IsoDay) {
    const all = await this.load(tx);
    return this.view(
      all.find((x) => x.code === code)!,
      all,
      today,
      await this.targetTypes(tx),
    );
  }

  /** KPI code → codes of the active target types that use it. */
  private async targetTypes(tx: Tx): Promise<Map<string, string[]>> {
    const out = new Map<string, string[]>();
    for (const t of (await masterValues(tx, 'target_type')).values())
      if (typeof t.metadata.kpiKey === 'string')
        out.set(t.metadata.kpiKey, [...(out.get(t.metadata.kpiKey) ?? []), t.code]);
    return out;
  }

  private startDay(input: { effectiveFrom?: string; restateFrom?: string; reason?: string }, today: IsoDay): IsoDay {
    if (input.restateFrom === undefined) {
      if (input.effectiveFrom && input.effectiveFrom < today) throw past('effectiveFrom', today);
      return input.effectiveFrom ?? today;
    }
    const issues: FieldIssue[] = [];
    const min = `${addMonths(today, -RESTATE_MONTHS).slice(0, 7)}-01`;
    if (input.effectiveFrom)
      issues.push({ path: 'effectiveFrom', code: 'NOT_ALLOWED', params: { with: 'restateFrom' } });
    if (!input.restateFrom.endsWith('-01')) issues.push({ path: 'restateFrom', code: 'NOT_FIRST_OF_MONTH' });
    if (input.restateFrom < min || input.restateFrom > today)
      issues.push({ path: 'restateFrom', code: 'OUT_OF_RANGE', params: { min, max: today } });
    if (!input.reason) issues.push({ path: 'reason', code: 'REQUIRED' });
    if (issues.length) throw invalid('The past cannot be calculated again like this', issues);
    return input.restateFrom;
  }

  /**
   * A restatement replaces every version since its first day. A part the request leaves out comes from that day; when
   * today's definition has another value there, saving would bring the old one back unnoticed, so it has to be sent.
   */
  private assertNoSilentReturn(
    input: z.output<typeof KpiDefinitionUpdateRequest>,
    base: KpiVersionView | null,
    now: KpiVersionView | null,
  ) {
    if (!base || !now || base === now) return;
    const issues: FieldIssue[] = [];
    const need = (path: string) =>
      issues.push({ path, code: 'REQUIRED', params: { changedSince: now.effectiveFrom, version: now.version } });
    if (!input.formula && !sameFormula(base.formula, now.formula)) need('formula');
    if (!input.direction && base.direction !== now.direction) need('direction');
    if (input.thresholds === undefined && JSON.stringify(base.thresholds) !== JSON.stringify(now.thresholds))
      need('thresholds');
    if (issues.length) throw invalid('The definition was changed since this day. Please send it completely', issues);
  }

  /** kpi_versions is append-only for the API role: a version is never changed afterwards. */
  private async writeVersion(
    tx: Tx,
    auth: AuthContext,
    kpiId: string,
    version: number,
    definition: Record<string, unknown>,
    effectiveFrom: IsoDay,
    note: string | undefined,
  ) {
    // `release` belongs to the versions of a product upgrade only
    const { release: _release, ...own } = definition;
    await tx.kpiVersion.create({
      data: {
        tenantId: auth.tenantId,
        kpiId,
        version,
        definition: own as Prisma.InputJsonValue,
        effectiveFrom: dayToDate(effectiveFrom),
        changeNote: note ?? null,
        actorUserId: auth.userId,
      },
    });
  }

  /** A KPI in use cannot be switched off: by an active target type, or as a component of an active KPI. */
  private async assertUnused(tx: Tx, code: string, all: LoadedKpi[], today: IsoDay) {
    const targetTypes = (await this.targetTypes(tx)).get(code);
    if (targetTypes)
      throw new AppError('CONFLICT', 'This KPI is used by a target type', { reason: 'IN_USE', targetTypes });
    this.assertNoComponent(
      code,
      all.filter((x) => x.active),
      today,
    );
  }

  private assertNoComponent(code: string, all: LoadedKpi[], today: IsoDay) {
    const kpis = all
      .filter((x) => liveVersions(x.versions, today).some((v) => Object.hasOwn(v.formula!.components ?? {}, code)))
      .map((x) => x.code);
    if (kpis.length) throw new AppError('CONFLICT', 'This KPI is part of another KPI', { reason: 'IN_USE', kpis });
  }
}

const past = (path: string, min: IsoDay) =>
  invalid('A definition cannot start in the past', [{ path, code: 'OUT_OF_RANGE', params: { min } }]);
