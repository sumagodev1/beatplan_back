import { Injectable } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import type { AuthContext } from '../common/decorators/auth-context.js';
import type { IsoDay } from '../common/dates.js';
import { AppError } from '../common/errors/app-error.js';
import { derive, kpiAccess, type KpiFormula, PLANNED_SOURCES } from '../insights/kpi/catalogue.js';
import { type LoadedKpi, readMeta, versionOn } from '../insights/kpi/definitions.js';
import type { FigureAccess, Opening } from '../insights/kpi/figure-access.js';
import { type FirstDay, measuresOf } from '../insights/kpi/figure-engine.js';
import { isLocation, TOTAL } from '../insights/kpi/figure-reader.js';
import {
  type FigureContext,
  type FigurePlan,
  type FigureWays,
  FiguresService,
  type KpiValueView,
} from '../insights/kpi/figures.service.js';
import { REPORTING_TREE } from '../hierarchy/hierarchy-sql.js';
import type { Tx } from '../prisma/prisma.service.js';
import type { EffectiveAuthz } from '../rbac/authz.service.js';
import { PERM } from '../rbac/permission-keys.js';
import { achievementOf } from './target-rules.js';
import { addable, addUpTargets, firstDayOf, sumKey, type SumPart, type TargetSum } from './target-sums.js';

/**
 * Why a value of the targets API is missing (the reasons of the figures, §2.8 / §2.8b). NOT_OPEN (P11-C81): the caller
 * sees the target, but not the figures of its KPI (a key, a module, or the scope of a key on the subject is missing).
 */
export type TargetReason = 'NO_BASE' | 'RETENTION' | 'BUILDING' | 'SCOPE' | 'PARTIAL' | 'NOT_OPEN';
/** Reasons of the figure engine for leaving a KPI out that mean: its figures are not open to the caller */
const SHUT: ReadonlySet<string> = new Set(['SCOPE', 'MODULE', 'PERMISSION']);
export type TargetFigure = {
  /** null = no value of the figures (the caller uses the target in force) */
  target: number | null;
  planned: number | null;
  actual: number | null;
  gap: number | null;
  achievementPct: number | null;
  reason?: TargetReason;
  hiddenPeople?: true;
  closedValueAvailable?: false;
  /** the KPI of the type has a planned side of its own (`plannedSource`): `planned` is that figure, never a commitment */
  ownPlanned?: true;
};
export type KpiFigure = { code: string; labels: Record<string, string>; unit: string; value: number | null };
/** Who asks: the keys and modules of the request (the figures check them like for `/kpis/values`). */
export type FigureCaller = { auth: AuthContext; authz: EffectiveAuthz; modules: ReadonlySet<string> };
export type TargetAsk = FigureCaller & {
  subject: { kind: 'NODE' | 'USER'; id: string };
  periodId: string;
  /**
   * Target types of the subject in this period, with the KPI each is measured with (master `target_type`). `draftValue`:
   * a target that is not in force (a draft, or waiting for approval) counts nowhere (P11-C61), so its detail compares
   * this value with the actual of the KPI, by the same rules (2 decimals, PARTIAL, SCOPE).
   */
  types: readonly { code: string; kpiKey: string | null; draftValue?: number }[];
  /** Also the list of KPIs of the subject (achievement route) */
  kpis: boolean;
  /** Keys every figure needs besides its own (`FigureOptions.alsoKeys`: the export keys of the RPT-23 file) */
  alsoKeys?: readonly string[];
  /**
   * false: no entry in the location access log here — nobody has seen anything yet (a job reads for a notice it may
   * not send). The answer's `located` names whose location data each type used, for the entry when it is shown.
   */
  logAccess?: false;
};
/** Whose location data the figures used (§2.8b), as the access log names it: the person asked about, the days, by type */
export type TargetLocated = {
  subject: string | null;
  days: { from: IsoDay; to: IsoDay };
  byType: ReadonlyMap<string, readonly string[]>;
};
/** A {@link TargetAsk} inside a context that is there already (its keys, modules and `alsoKeys`) */
export type InsideAsk = Omit<TargetAsk, keyof FigureCaller | 'alsoKeys'> & {
  /** Keys that show the target to the caller; without them that of the targets screens. RPT-23: also `report.data.view` */
  surfaces?: readonly string[];
  /** Keys needed with each of `surfaces`, in their own scope (`PlanOptions.also`): a card of a dashboard. Not with `kpis` */
  also?: readonly string[];
};
/** Many subjects of one kind: each type with the ids that have a target of it. Never the caller's own id. */
export type ManyAsk = {
  kind: 'NODE' | 'USER';
  periodId: string;
  types: readonly { code: string; kpiKey: string | null; ids: readonly string[] }[];
  surfaces: readonly string[];
  /** As for one subject (`InsideAsk.also`) */
  also?: readonly string[];
  /** Nothing is written to the location log: `seen` names the people */
  silent: boolean;
};
/** null = the subject is not open to the caller by the rule of the figures (§2.8): every value is NOT_OPEN. */
export type TargetAnswer = { items: Map<string, TargetFigure>; kpis: KpiFigure[]; located: TargetLocated } | null;

type TypeAsk = Parameters<FiguresService['plan']>[2];
type OpenTo = (w: FigureWays) => Promise<Map<string, Opening | null>>;
/** The openings of each set of keys */
type Ways = Map<string, Map<string, Opening | null>>;

/** Codes of the figures this class adds to the request; no KPI of an organization can have them (codes are snake_case). */
const OWN = '#';
const PCT = `${OWN}achievement`;
const GAP = `${OWN}gap`;
const plannedCode = (type: string) => `${OWN}planned:${type}`;
const FIRST_DAY = '0001-01-01';

const num = (x: string | null | undefined): number | null => (x == null ? null : Number(x));

/** A KPI that exists only in this request: same engine, same rules, never stored. */
function own(code: string, unit: string, formula: KpiFormula): LoadedKpi {
  return {
    id: '',
    code,
    labels: {},
    storedLabels: {},
    unit,
    aggregation: formula.kind,
    active: true,
    sortOrder: 0,
    version: 0,
    definition: {},
    versions: [
      {
        version: 1,
        effectiveFrom: FIRST_DAY,
        formula,
        direction: 'UP',
        thresholds: null,
        plannedSource: null,
        changeNote: null,
        release: null,
        actorUserId: null,
        createdAt: new Date(0),
      },
    ],
  };
}

/**
 * Values of the targets API from the facts (PHASE11_CONTRACT §2.5, §2.8, §2.8b, P11-C60, P11-C61, P11-K66): achievement
 * and gap are the figures of kind TARGET for the type, so the route, the phone and `/kpis/values` say the same — the target
 * in force or the frozen one, the frozen actual of a closed week, `PARTIAL` with a depth or hidden people, `SCOPE` when the
 * subject is not open by the rule of the figures, the access log for GPS measures, target and actual as sent (2 decimals).
 * The planned side is the KPI's `plannedSource` calculated by the same engine (COVERAGE: Σ coverage_planned ÷ Σ due).
 * One answer = one state of the database (`FiguresService.answer`).
 */
@Injectable()
export class TargetFigures {
  constructor(private readonly refs: ModuleRef) {}

  private figures(): FiguresService {
    return this.refs.get(FiguresService, { strict: false });
  }

  async read(a: TargetAsk): Promise<TargetAnswer> {
    try {
      return await this.figures().answer(
        a.auth,
        a.authz,
        a.modules,
        (tx, c) => this.make(tx, c, a),
        (tx, p0) => this.work(tx, p0, a),
        { alsoKeys: a.alsoKeys },
      );
    } catch (err) {
      if (err instanceof AppError && err.code === 'NOT_FOUND') return null;
      throw err;
    }
  }

  /**
   * The same answer inside a transaction and context that the caller already has (RPT-23, §4.2c: its rows ARE the
   * achievement route). The keys a file needs besides are those of the context (`alsoKeys`); the context is not changed.
   */
  async inside(tx: Tx, c: FigureContext, a: InsideAsk): Promise<TargetAnswer> {
    let p0: FigurePlan;
    try {
      p0 = await this.make(tx, { ...c }, a);
    } catch (err) {
      if (err instanceof AppError && err.code === 'NOT_FOUND') return null;
      throw err;
    }
    return this.work(tx, p0, a);
  }

  /**
   * `inside` for the targets of many people, or of many nodes of the reporting tree, at once (RPT-23: a file has thousands
   * of them): the same figures by the same engine, as rows of one question for each target type and way in, instead of one
   * question for each subject. Without the caller, whose own figures follow another rule (`inside`). An id that is missing
   * in the answer is not open by the rule of the figures: every value is NOT_OPEN.
   */
  async many(
    tx: Tx,
    c0: FigureContext,
    a: ManyAsk,
  ): Promise<{ items: Map<string, Map<string, TargetFigure>>; seen: string[] }> {
    const f = this.figures();
    const c = { ...c0 };
    c.surfaces = a.surfaces.filter((k) => c.viewer.permissions.has(k));
    c.kpis = [...c.kpis.filter((k) => !k.code.startsWith(OWN)), ...this.added(c, a.types)];
    const codes = new Set(c.kpis.map((k) => k.code));
    const items = new Map<string, Map<string, TargetFigure>>();
    const seen = new Set<string>();
    const of = a.kind === 'NODE' ? { kind: a.kind, treeKey: REPORTING_TREE } : { kind: a.kind };
    const all = [...new Set(a.types.flatMap((t) => t.ids))];
    const openTo = this.opener(tx, c, of, all);
    // the subject itself: with none of its figures open, the target is still known by the other rule (NOT_OPEN)
    const also = a.also ?? [];
    for (const [id, o] of await openTo({ own: [...also, ...c.alsoKeys], standIn: null }))
      if (o) items.set(id, new Map());
    const starts = await f.engine.reader.startsOf(tx, of, all);
    const first: FirstDay = (key, r) => firstDayOf(starts.get(key), r);
    for (const type of a.types) {
      const plan = codes.has(plannedCode(type.code)) ? [plannedCode(type.code)] : [];
      const ask = {
        codes: [PCT, GAP, ...plan],
        subject: { kind: 'ORG' as const },
        filters: {},
        period: { periodId: a.periodId },
        targetType: type.code,
      };
      const { ways, groups } = await this.doors(tx, c, ask, also, [...new Set(type.ids)], openTo);
      for (const ids of groups.values()) {
        const put = (id: string, v: TargetFigure) => items.get(id)?.set(type.code, v);
        const p = await this.planOf(tx, c, ask, also, ways, ids[0]!);
        if (p === 'SHUT') for (const id of ids) put(id, shut());
        if (typeof p === 'string') continue;
        const e = await f.evaluate(
          tx,
          p,
          a.kind === 'NODE' ? { by: 'NODE', treeKey: REPORTING_TREE, ids } : { by: 'USER', ids },
          first,
        );
        const values = await f.values(tx, p, e, ids, {
          list: true,
          targets: { kind: a.kind, treeKey: a.kind === 'NODE' ? REPORTING_TREE : null, ids, first },
          ...(a.kind === 'USER' ? { person: (key: string) => key || null } : {}),
        });
        for (const id of e.seen) seen.add(id);
        if (!a.silent) await f.logLocation(tx, p, e);
        const own = plan.length ? { ownPlanned: true as const } : {};
        for (const id of ids) {
          const vals = new Map(values.get(id)!.map((v) => [v.code, v]));
          const figure = this.figure(p.omitted, vals.get(PCT), vals.get(GAP), vals.get(plannedCode(type.code)));
          put(id, { ...figure, ...own });
        }
      }
    }
    return { items, seen: [...seen].sort() };
  }

  /**
   * The sums of the targets of many people by type and period (`sumKey`), each person as in `many`; `planned`: with the
   * planned side. null = the KPI of a type cannot be added up by the database (`addable`): ask `many`. A type whose
   * values cannot be added (AVG) has no target and no actual in a sum, so without location data, whose viewer is
   * recorded, nothing of it is calculated.
   */
  async sums(
    tx: Tx,
    c0: FigureContext,
    a: {
      periodIds: readonly string[];
      /** `additive`: its values can be added (aggregation SUM) */
      types: readonly { code: string; kpiKey: string | null; additive: boolean }[];
      /** Never the caller's own id */
      ids: readonly string[];
      surfaces: readonly string[];
      also?: readonly string[];
      planned: boolean;
    },
  ): Promise<Map<string, TargetSum | null>> {
    const f = this.figures();
    const c = { ...c0 };
    c.surfaces = a.surfaces.filter((k) => c.viewer.permissions.has(k));
    c.kpis = [...c.kpis.filter((k) => !k.code.startsWith(OWN)), ...this.added(c, a.types)];
    const codes = new Set(c.kpis.map((k) => k.code));
    const out = new Map<string, TargetSum | null>();
    const ids = [...new Set(a.ids)];
    if (!ids.length) return out;
    const also = a.also ?? [];
    const openTo = this.opener(tx, c, { kind: 'USER' }, ids);
    const base = await openTo({ own: [...also, ...c.alsoKeys], standIn: null });
    const inside = ids.filter((id) => base.get(id));
    const outside = ids.filter((id) => !base.get(id));
    const starts = await f.engine.reader.startsOf(tx, { kind: 'USER' }, ids);
    /** People of a group by its number: the same people are one group, whatever the type and period */
    const groups: string[][] = [];
    const numbers = new Map<string, number>();
    const numberOf = (key: string, people: string[]) => {
      if (!numbers.has(key)) numbers.set(key, groups.push(people) - 1);
      return numbers.get(key)!;
    };
    const parts: SumPart[] = [];
    for (const type of a.types) {
      const mine: SumPart[] = [];
      let all = true;
      for (const periodId of a.periodIds) {
        const ask = {
          codes: [PCT, ...(a.planned && codes.has(plannedCode(type.code)) ? [plannedCode(type.code)] : [])],
          subject: { kind: 'ORG' as const },
          filters: {},
          period: { periodId },
          targetType: type.code,
        };
        const shutPart = {
          ...{ periodId, type: type.code, shut: true, actual: null, planned: null, frozen: null },
          located: false,
        };
        if (outside.length) mine.push({ ...shutPart, group: numberOf('outside', outside) });
        if (!inside.length) continue;
        const { ways, groups: same } = await this.doors(tx, c, ask, also, inside, openTo);
        for (const [key, people] of same) {
          const group = numberOf(JSON.stringify([[...ways.keys()], key]), people);
          const p = await this.planOf(tx, c, ask, also, ways, people[0]!);
          if (typeof p === 'string') {
            mine.push({ ...shutPart, shut: p === 'SHUT', group });
            continue;
          }
          const part = this.partOf(p, type);
          all &&= [part.actual, part.planned?.live, part.planned?.closed].every((x) => !x || addable(x));
          mine.push({ ...part, periodId, type: type.code, group });
        }
      }
      if (all) parts.push(...mine);
      else for (const id of a.periodIds) out.set(sumKey(id, type.code), null);
    }
    const of = new Map<string, number[]>(ids.map((id) => [id, []]));
    for (const g of new Set(parts.map((p) => p.group))) for (const id of groups[g]!) of.get(id)!.push(g);
    const people = ids.map((id) => ({ id, groups: of.get(id)!, start: starts.get(id) ?? null }));
    for (const [key, v] of await addUpTargets(tx, f.engine, c, parts, people)) out.set(key, v);
    return out;
  }

  /** What `values` would be asked for each person of this plan. */
  private partOf(
    p: FigurePlan,
    { code, additive }: { code: string; additive: boolean },
  ): Omit<SumPart, 'periodId' | 'type' | 'group'> {
    const ask = (of: string, edition: 'LIVE' | 'CLOSED') => {
      const i = p.items.find((x) => x.kpi.code === of);
      const all = i ? this.figures().asksOf(p, i) : [];
      return all.find((x) => x.id === `${of}|main|${edition}`) ?? null;
    };
    const type = p.items.find((i) => i.kpi.code === PCT)?.type;
    const actual = ask(PCT, 'LIVE');
    const planned = additive ? ask(plannedCode(code), 'LIVE') : null;
    const located = !!actual && measuresOf(actual).some(isLocation);
    return {
      shut: p.omitted.some((o) => o.code === PCT && SHUT.has(o.reason)),
      actual: additive || located ? actual : null,
      located,
      planned: planned && { live: planned, closed: ask(plannedCode(code), 'CLOSED') },
      frozen: type ? { kpiKey: type.kpiKey, alone: type.alone } : null,
    };
  }

  /** `FigureAccess.openMany` for these subjects, each set of keys once. */
  private opener(tx: Tx, c: FigureContext, of: Parameters<FigureAccess['openMany']>[4], ids: string[]): OpenTo {
    const opened = new Map<string, Map<string, Opening | null>>();
    return async (w) => {
      const key = JSON.stringify(w);
      let m = opened.get(key);
      if (!m) {
        m = await this.figures().access.openMany(tx, c.auth, c.surfaces, w.own, of, ids, c.today, w.standIn);
        opened.set(key, m);
      }
      return m;
    };
  }

  /** Which keys the figures of a type need (the plan names them, whoever asks), and the subjects with the same ways in. */
  private async doors(
    tx: Tx,
    c: FigureContext,
    ask: TypeAsk,
    also: readonly string[],
    ids: readonly string[],
    openTo: OpenTo,
  ): Promise<{ ways: Ways; groups: Map<string, string[]> }> {
    const sets = new Map<string, FigureWays>();
    const probe = (w: FigureWays) => {
      sets.set(JSON.stringify(w), w);
      return null;
    };
    await this.figures()
      .plan(tx, c, ask, { opening: probe, also })
      .catch((err) => {
        if (!(err instanceof AppError) || err.code !== 'NOT_FOUND') throw err;
      });
    const ways: Ways = new Map();
    for (const [key, w] of sets) ways.set(key, await openTo(w));
    // subjects with the same ways in are one question. An opening is one object for everybody it opens
    const numbers = new Map<Opening | null, number>();
    const groups = new Map<string, string[]>();
    for (const id of ids) {
      const key = [...ways.values()]
        .map((m) => {
          const o = m.get(id) ?? null;
          if (!numbers.has(o)) numbers.set(o, numbers.size);
          return numbers.get(o);
        })
        .join();
      const g = groups.get(key);
      if (g) g.push(id);
      else groups.set(key, [id]);
    }
    return { ways, groups };
  }

  /** The plan of everybody who has the same ways in as `id`; SHUT = no figure is open, NONE = there is no such figure. */
  private async planOf(
    tx: Tx,
    c: FigureContext,
    ask: TypeAsk,
    also: readonly string[],
    ways: Ways,
    id: string,
  ): Promise<FigurePlan | 'SHUT' | 'NONE'> {
    try {
      const opening = (w: FigureWays) => ways.get(JSON.stringify(w))?.get(id) ?? null;
      return await this.figures().plan(tx, c, ask, { opening, also });
    } catch (err) {
      if (err instanceof AppError && err.code === 'NOT_FOUND') return 'SHUT';
      if (err instanceof AppError && err.code === 'VALIDATION_FAILED') return 'NONE';
      throw err;
    }
  }

  /** The keys behind the figures of these target types: that of the targets and those of each KPI, in every version. */
  keysOf(c: FigureContext, types: readonly { code: string; kpiKey: string | null }[]): string[] {
    const formulas = new Map(c.kpis.map((k) => [k.code, latest(k)]));
    const kpis = [...c.kpis.filter((k) => types.some((t) => t.kpiKey === k.code)), ...this.added(c, types)];
    const of = kpis.flatMap((k) => k.versions.flatMap((v) => derive(v.formula, formulas).requires));
    return [...new Set([PERM.targetView, ...of])].sort();
  }

  private make(tx: Tx, c: FigureContext, a: InsideAsk): Promise<FigurePlan> {
    // the figures of a target are seen with the key that shows targets, in its scope (§2.8)
    c.surfaces = (a.surfaces ?? [PERM.targetView]).filter((k) => c.viewer.permissions.has(k));
    c.kpis = [...c.kpis.filter((k) => !k.code.startsWith(OWN)), ...this.added(c, a.types)];
    const period = { periodId: a.periodId };
    const ask = { codes: a.kpis ? listed(c) : [], subject: a.subject, filters: {}, period };
    return this.figures().plan(tx, c, ask, { also: a.also });
  }

  private async work(tx: Tx, p0: FigurePlan, a: InsideAsk): Promise<NonNullable<TargetAnswer>> {
    const f = this.figures();
    const { subject } = a;
    const period = { periodId: a.periodId };
    const e0 = await f.evaluate(tx, p0, null);
    const shown = new Map((await f.values(tx, p0, e0, [TOTAL])).get(TOTAL)!.map((v) => [v.code, v]));
    const items = new Map<string, TargetFigure>();
    const codes = new Set(p0.c.kpis.map((k) => k.code));
    const byType = new Map<string, string[]>();
    for (const { code: type, kpiKey, draftValue } of a.types) {
      const draft = draftValue !== undefined;
      const plan = codes.has(plannedCode(type)) ? [plannedCode(type)] : [];
      if (draft && !(kpiKey && codes.has(kpiKey))) {
        items.set(type, { ...EMPTY, target: draftValue });
        continue;
      }
      const asked = draft ? [kpiKey!, ...plan] : [PCT, GAP, ...plan];
      let p;
      try {
        const which = draft ? {} : { targetType: type };
        p = await f.plan(tx, p0.c, { codes: asked, subject, filters: {}, period, ...which }, { also: a.also });
      } catch (err) {
        // nothing of it is open to the caller: NOT_OPEN
        if (err instanceof AppError && err.code === 'NOT_FOUND') items.set(type, shut());
        if (err instanceof AppError && (err.code === 'NOT_FOUND' || err.code === 'VALIDATION_FAILED')) continue;
        throw err;
      }
      const e = await f.evaluate(tx, p, null);
      const vals = new Map((await f.values(tx, p, e, [TOTAL])).get(TOTAL)!.map((v) => [v.code, v]));
      for (const who of e.seen) e0.seen.add(who);
      byType.set(type, [...e.seen].sort());
      const planned = vals.get(plannedCode(type));
      const own = plan.length ? { ownPlanned: true as const } : {};
      if (draft) {
        // a node figure with a depth is never the whole node (§2.8, P11-K70)
        const cut = subject.kind === 'NODE' && p.items.some((i) => i.opening.limit !== null);
        const actual = { code: kpiKey!, value: vals.get(kpiKey!) };
        items.set(type, { ...this.draft(draftValue, p.omitted, actual, planned, cut), ...own });
      } else items.set(type, { ...this.figure(p.omitted, vals.get(PCT), vals.get(GAP), planned), ...own });
    }
    const kpis = a.kpis ? await this.kpiList(tx, f, p0, e0.seen, a.periodId, shown) : [];
    if (a.logAccess !== false) await f.logLocation(tx, p0, e0);
    const located: TargetLocated = {
      subject: subject.kind === 'USER' ? subject.id : null,
      days: { from: p0.days.from, to: p0.days.to },
      byType,
    };
    return { items, kpis, located };
  }

  /** Achievement and gap of each type, and the planned side of the KPI of each type that has one. */
  private added(c: FigureContext, types: readonly { code: string; kpiKey: string | null }[]): LoadedKpi[] {
    const out = [
      own(PCT, 'PERCENT', { kind: 'TARGET', numerator: { actual: 1 }, denominator: { target: 1 }, scale: 100 }),
      own(GAP, 'COUNT', { kind: 'TARGET', numerator: { target: 1, actual: -1 }, scale: 1 }),
    ];
    const byCode = new Map(c.kpis.map((k) => [k.code, k]));
    for (const { code: type, kpiKey } of types) {
      const kpi = byCode.get(kpiKey ?? '');
      if (!kpi) continue;
      const source = versionOn(kpi.versions, c.today)?.plannedSource ?? readMeta(kpi.definition).plannedSource;
      const formula = source ? PLANNED_SOURCES[source] : undefined;
      if (formula) out.push(own(plannedCode(type), kpi.unit, formula));
    }
    return out;
  }

  private draft(
    target: number,
    omitted: readonly { code: string; reason: string }[],
    { code, value: v }: { code: string; value: KpiValueView | undefined },
    planned: KpiValueView | undefined,
    cut: boolean,
  ): TargetFigure {
    const base = { ...EMPTY, target, planned: num(planned?.value) };
    if (omitted.some((o) => o.code === code && SHUT.has(o.reason))) return { ...base, reason: 'NOT_OPEN' };
    if (!v) return base;
    const actual = num(v.value);
    if (actual === null) return { ...base, ...(v.reason ? { reason: v.reason } : {}) };
    if (cut || v.hiddenPeople)
      return { ...base, actual, reason: 'PARTIAL', ...(v.hiddenPeople ? { hiddenPeople: true as const } : {}) };
    // target and actual as sent, 2 decimals (P11-C60)
    return { ...base, actual, ...achievementOf(target, actual, v.direction) };
  }

  private figure(
    omitted: readonly { code: string; reason: string }[],
    pct: KpiValueView | undefined,
    gap: KpiValueView | undefined,
    planned: KpiValueView | undefined,
  ): TargetFigure {
    const out = omitted.find((o) => o.code === PCT);
    const plan = planned?.value ?? null;
    if (out && SHUT.has(out.reason)) return { ...shut(), planned: num(plan) };
    if (!pct) return { target: null, planned: num(plan), actual: null, gap: null, achievementPct: null };
    return {
      target: num(pct.denominator),
      planned: num(plan),
      actual: num(pct.numerator),
      gap: num(gap?.value),
      achievementPct: num(pct.value),
      ...(pct.reason ? { reason: pct.reason } : {}),
      ...(pct.hiddenPeople ? { hiddenPeople: true as const } : {}),
      ...(pct.closedValueAvailable === false ? { closedValueAvailable: false as const } : {}),
    };
  }

  /**
   * Every KPI of the organization with its value for the subject (the figures' rules: one without permission or module
   * has none). A closed week answers with its frozen values (`kpi_snapshots`, "Closed weeks never change"), also for a KPI
   * that is switched off by now, by the rules of §2.8 / §2.8b: only when the caller may see the KPI; the frozen value of a
   * node is the whole node, so never with a depth and never for a GPS measure (those get the live value within the
   * caller's scope); the frozen GPS value of a person is shown like a live one and writes the access log.
   */
  private async kpiList(
    tx: Tx,
    f: FiguresService,
    p: FigurePlan,
    seen: Set<string>,
    periodId: string,
    shown: Map<string, KpiValueView>,
  ): Promise<KpiFigure[]> {
    const { c } = p;
    const subject = p.subject.subject as { kind: 'NODE' | 'USER'; id: string };
    const frozen = await tx.kpiSnapshot.findMany({
      where: { periodId, subjectKind: subject.kind, subjectId: subject.id, frozen: true },
      select: { kpiCode: true, actualValue: true },
    });
    const fm = new Map(frozen.map((x) => [x.kpiCode, x.actualValue]));
    const omitted = new Set(p.omitted.map((o) => o.code));
    const items = new Map(p.items.map((i) => [i.kpi.code, i]));
    const formulas = new Map(c.kpis.map((k) => [k.code, latest(k)]));
    const viewer = { ...c.viewer, own: p.subject.own };
    const out: KpiFigure[] = [];
    for (const k of c.kpis
      .filter((x) => !x.code.startsWith(OWN) && (x.active || fm.has(x.code)))
      .sort((x, y) => x.sortOrder - y.sortOrder || x.code.localeCompare(y.code))) {
      const v = shown.get(k.code);
      const live = v && !omitted.has(k.code) ? num(v.value) : null;
      const kept = fm.get(k.code);
      let value = live;
      if (kept !== undefined)
        value = await this.frozenValue(tx, f, p, k.code, kept, formulas, viewer, items, live, seen);
      else if (!k.active) value = null;
      out.push({ code: k.code, labels: k.labels, unit: k.unit, value });
    }
    return out;
  }

  private async frozenValue(
    tx: Tx,
    f: FiguresService,
    p: FigurePlan,
    code: string,
    kept: { toString(): string } | null,
    formulas: Map<string, KpiFormula | null>,
    viewer: FigureContext['viewer'] & { own: boolean },
    items: Map<string, FigurePlan['items'][number]>,
    live: number | null,
    seen: Set<string>,
  ): Promise<number | null> {
    const formula = formulas.get(code) ?? null;
    // a definition the upgrade could not translate has no formula: the rule of Phase 8 holds for its frozen value —
    // whoever sees the targets (it has no GPS measure: Phase 8 had none)
    if (
      formula ? !kpiAccess(formula, formulas, viewer).allowed : !(viewer.own || viewer.permissions.has(PERM.targetView))
    )
      return null;
    // the keys every figure needs besides (the export keys of a file): without one, no figure at all
    if (p.c.alsoKeys.some((k) => !viewer.permissions.has(k))) return null;
    const requires = formula ? derive(formula, formulas).requires : [];
    const gps = requires.includes(PERM.gpsTimelineView);
    const subject = p.subject.subject as { kind: 'NODE' | 'USER'; id: string };
    const value = kept == null ? null : Number(kept.toString());
    // the person or node must be open by the scope of every key the KPI needs, as for its live value (§2.8): holding
    // the keys is not enough (visit.record.view OWN does not open another person's visits)
    const opening =
      items.get(code)?.opening ??
      (await f.access.open(tx, p.c.auth, p.c.surfaces, [...requires, ...p.c.alsoKeys], p.subject, {}, p.c.today));
    if (!opening) return null;
    if (subject.kind === 'USER') {
      if (gps && value !== null && subject.id !== p.c.auth.userId) seen.add(subject.id);
      return value;
    }
    // the frozen GPS value of a node: only where everybody counts (§2.8b, the one rule of FiguresService.whoCounts: ORG
    // scope on gps.timeline.view and on every key a file needs besides), and with no depth
    if (gps && f.whoCounts(p.c, opening.visible) !== null) return live;
    return opening.limit === null ? value : live;
  }
}

/** The formula of the last version of a KPI (also one that is switched off now). */
function latest(k: LoadedKpi): KpiFormula | null {
  return [...k.versions].reverse().find((v) => v.formula)?.formula ?? null;
}

const EMPTY: TargetFigure = { target: null, planned: null, actual: null, gap: null, achievementPct: null };
const shut = (): TargetFigure => ({ ...EMPTY, reason: 'NOT_OPEN' });

/** KPIs of the list: active ones that are not targets (a TARGET figure needs a type). */
function listed(c: FigureContext): string[] {
  return c.kpis
    .filter((k) => k.active && !k.code.startsWith(OWN))
    .filter((k) => versionOn(k.versions, c.today)?.formula?.kind !== 'TARGET')
    .map((k) => k.code);
}
