import { PERM } from '../../rbac/permission-keys.js';

/**
 * Measure catalogue of the KPI engine (PHASE11_CONTRACT §2.1, §2.4). Measures are platform code; which of them a KPI
 * uses, with which weights, is organization data (`kpi_definitions.definition.formula`). View keys, modules and
 * "has a closed value" of a KPI are always derived from here (§2.3), never read from a client or from a stored row.
 */
type L3 = { en: string; hi: string; mr: string };
const L = (en: string, hi: string, mr: string): L3 => ({ en, hi, mr });

/** DAY = column of kpi_daily_facts; PERIOD = column of kpi_period_facts (never mixed with DAY); TARGET = target engine */
export type MeasureGrain = 'DAY' | 'PERIOD' | 'TARGET';
export type MeasureType = 'COUNT' | 'DAYS' | 'MINUTES' | 'KM' | 'MONEY' | 'VALUE';
export type Measure = {
  key: string;
  labels: L3;
  grain: MeasureGrain;
  type: MeasureType;
  /** Permission key that opens the source data; its module (unit test: the module of the key in the catalogue) */
  requires: string;
  module: string;
  /** Kept in the CLOSED edition of a closed week (§2.7) */
  frozen: boolean;
};

type Source = { requires: string; module: string; frozen: boolean };
const ATTENDANCE: Source = { requires: PERM.attendanceView, module: 'attendance', frozen: false };
const PLAN: Source = { requires: PERM.planView, module: 'beat_planning', frozen: true };
const VISIT: Source = { requires: PERM.visitView, module: 'visits', frozen: true };
const CUSTOMER: Source = { requires: PERM.customerView, module: 'customers', frozen: false };
const TASK: Source = { requires: PERM.taskView, module: 'tasks', frozen: false };
const APPROVAL: Source = { requires: PERM.approvalInbox, module: 'approvals', frozen: false };
const GPS: Source = { requires: PERM.gpsTimelineView, module: 'gps_tracking', frozen: false };
const CLAIM: Source = { requires: PERM.expClaimView, module: 'expenses', frozen: false };
const TARGET: Source = { requires: PERM.targetView, module: 'targets', frozen: false };

const m = (key: string, s: Source, type: MeasureType, labels: L3, over: Partial<Measure> = {}): Measure => ({
  key,
  labels,
  grain: 'DAY',
  type,
  ...s,
  ...over,
});

export const MEASURES: readonly Measure[] = [
  m('working_day', ATTENDANCE, 'DAYS', L('Working days', 'कार्य दिवस', 'कामाचे दिवस')),
  m('attended_days', ATTENDANCE, 'DAYS', L('Days attended', 'उपस्थित दिन', 'हजर दिवस')),
  m('half_days', ATTENDANCE, 'DAYS', L('Half days', 'आधे दिन', 'अर्धे दिवस')),
  m('absent_days', ATTENDANCE, 'DAYS', L('Absent days', 'अनुपस्थित दिन', 'गैरहजर दिवस')),
  m('leave_days', ATTENDANCE, 'DAYS', L('Leave days', 'छुट्टी के दिन', 'रजेचे दिवस')),
  m('late_days', ATTENDANCE, 'DAYS', L('Late days', 'देरी के दिन', 'उशिराचे दिवस')),
  m('early_exit_days', ATTENDANCE, 'DAYS', L('Early-exit days', 'जल्दी जाने के दिन', 'लवकर गेलेले दिवस')),
  m('late_minutes', ATTENDANCE, 'MINUTES', L('Late minutes', 'देरी के मिनट', 'उशिराची मिनिटे')),
  m('worked_minutes', ATTENDANCE, 'MINUTES', L('Worked minutes', 'काम के मिनट', 'कामाची मिनिटे')),
  m('worked_off_days', ATTENDANCE, 'DAYS', L('Worked off days', 'छुट्टी के दिन किया काम', 'सुट्टीच्या दिवशी केलेले काम')),
  m('planned_visits', PLAN, 'COUNT', L('Planned visits', 'नियोजित विज़िट', 'नियोजित भेटी')),
  m('planned_to_date', PLAN, 'COUNT', L('Planned visits to date', 'आज तक नियोजित विज़िट', 'आजपर्यंत नियोजित भेटी')),
  m('completed_visits', VISIT, 'COUNT', L('Completed visits', 'पूर्ण विज़िट', 'पूर्ण भेटी')),
  m('completed_planned_visits', VISIT, 'COUNT', L('Completed planned visits', 'पूर्ण नियोजित विज़िट', 'पूर्ण नियोजित भेटी')),
  m('unplanned_visits', VISIT, 'COUNT', L('Unplanned visits', 'अनियोजित विज़िट', 'अनियोजित भेटी')),
  m('productive_visits', VISIT, 'COUNT', L('Productive visits', 'उत्पादक विज़िट', 'उत्पादक भेटी')),
  m('missed_visits', PLAN, 'COUNT', L('Missed visits', 'छूटी विज़िट', 'चुकलेल्या भेटी')),
  m('pending_visits', PLAN, 'COUNT', L('Pending visits', 'लंबित विज़िट', 'प्रलंबित भेटी')),
  m('carry_forward_count', PLAN, 'COUNT', L('Carried forward', 'आगे बढ़ाई गई विज़िट', 'पुढे ढकललेल्या भेटी')),
  m('rescheduled_visits', PLAN, 'COUNT', L('Rescheduled visits', 'पुनर्निर्धारित विज़िट', 'पुन्हा ठरवलेल्या भेटी')),
  m('reassigned_visits', PLAN, 'COUNT', L('Reassigned visits', 'पुनः सौंपी गई विज़िट', 'पुन्हा सोपवलेल्या भेटी')),
  m('planned_activities', PLAN, 'COUNT', L('Planned activities', 'नियोजित गतिविधियाँ', 'नियोजित उपक्रम'), {
    frozen: false,
  }),
  m('activities_done', PLAN, 'COUNT', L('Activities done', 'पूर्ण गतिविधियाँ', 'पूर्ण उपक्रम'), { frozen: false }),
  m('new_customers', CUSTOMER, 'COUNT', L('New customers', 'नए ग्राहक', 'नवीन ग्राहक')),
  m('tasks_due', TASK, 'COUNT', L('Tasks due', 'देय कार्य', 'देय कामे')),
  m('tasks_closed', TASK, 'COUNT', L('Tasks closed', 'पूर्ण कार्य', 'पूर्ण कामे')),
  m('tasks_on_time', TASK, 'COUNT', L('Tasks closed on time', 'समय पर पूर्ण कार्य', 'वेळेत पूर्ण कामे')),
  m('approvals_decided', APPROVAL, 'COUNT', L('Approvals decided', 'निर्णीत स्वीकृतियाँ', 'निर्णय झालेल्या मंजुऱ्या')),
  m('approval_minutes', APPROVAL, 'MINUTES', L('Approval minutes', 'स्वीकृति के मिनट', 'मंजुरीची मिनिटे')),
  m('distance_km', GPS, 'KM', L('Distance (km)', 'दूरी (किमी)', 'अंतर (किमी)')),
  m('expected_minutes', GPS, 'MINUTES', L('Expected tracking minutes', 'अपेक्षित ट्रैकिंग मिनट', 'अपेक्षित ट्रॅकिंग मिनिटे')),
  m('tracked_minutes', GPS, 'MINUTES', L('Tracked minutes', 'ट्रैक किए गए मिनट', 'ट्रॅक केलेली मिनिटे')),
  m('expense_approved', CLAIM, 'MONEY', L('Approved expenses', 'स्वीकृत व्यय', 'मंजूर खर्च')),
  // period measures (§2.4): one value per week or month, never added over days
  m('coverage_due', CUSTOMER, 'COUNT', L('Customers due', 'देय ग्राहक', 'भेट देय ग्राहक'), {
    grain: 'PERIOD',
    frozen: true,
  }),
  m('coverage_visited', CUSTOMER, 'COUNT', L('Due customers visited', 'विज़िट किए गए देय ग्राहक', 'भेट दिलेले देय ग्राहक'), {
    grain: 'PERIOD',
    frozen: true,
  }),
  m('coverage_planned', CUSTOMER, 'COUNT', L('Due customers planned', 'नियोजित देय ग्राहक', 'नियोजित देय ग्राहक'), {
    grain: 'PERIOD',
    frozen: true,
  }),
  m('visited_not_due', CUSTOMER, 'COUNT', L('Visited but not due', 'विज़िट हुई पर देय नहीं', 'देय नसताना भेट दिलेले'), {
    grain: 'PERIOD',
    frozen: true,
  }),
  m('no_frequency', CUSTOMER, 'COUNT', L('Customers without an interval', 'बिना अंतराल के ग्राहक', 'कालावधी नसलेले ग्राहक'), {
    grain: 'PERIOD',
    frozen: true,
  }),
  // the two sides of a target (formula kind TARGET only)
  m('actual', TARGET, 'VALUE', L('Actual', 'वास्तविक', 'प्रत्यक्ष'), { grain: 'TARGET' }),
  m('target', TARGET, 'VALUE', L('Target', 'लक्ष्य', 'लक्ष्य'), { grain: 'TARGET' }),
];
const BY_KEY = new Map(MEASURES.map((x) => [x.key, x]));

/** Measures of the organization's own data: a numeric field of the visit form, an outcome code (`dyn` column). */
export const DYN_MEASURE = /^(?:field:[A-Za-z][A-Za-z0-9_]{0,63}|outcome:[A-Za-z0-9][A-Za-z0-9_.-]{0,63})$/;
export const isDynMeasure = (key: string): boolean => DYN_MEASURE.test(key);

/** Measure of a key: a catalogue entry, or the visit measure behind `field:` / `outcome:`. */
export function measureOf(key: string): Measure | undefined {
  const known = BY_KEY.get(key);
  if (known || !isDynMeasure(key)) return known;
  const name = key.slice(key.indexOf(':') + 1);
  return m(key, VISIT, key.startsWith('field:') ? 'VALUE' : 'COUNT', L(name, name, name));
}

// ───────────────────────────── formulas (§2.3) ─────────────────────────────

export const KPI_UNITS = ['CURRENCY', 'COUNT', 'PERCENT', 'DURATION', 'DISTANCE'] as const;
export type KpiUnit = (typeof KPI_UNITS)[number];
export const KPI_KINDS = ['SUM', 'RATIO', 'COMPOSITE', 'TARGET'] as const;
export const KPI_DIRECTIONS = ['UP', 'DOWN', 'NONE'] as const;
export type KpiDirection = (typeof KPI_DIRECTIONS)[number];
export type Weights = Record<string, number>;
export type KpiThresholds = { good: number; warn: number };
export type KpiFormula = {
  kind: (typeof KPI_KINDS)[number];
  numerator?: Weights;
  denominator?: Weights;
  components?: Weights;
  scale: number;
};

const isWeights = (v: unknown): v is Weights =>
  !!v &&
  typeof v === 'object' &&
  !Array.isArray(v) &&
  Object.keys(v).length > 0 &&
  Object.values(v).every((x) => typeof x === 'number' && Number.isFinite(x));

/**
 * Formula of a stored definition, or null when there is none that can be calculated ("Please define this figure
 * again"): the reader never trusts the stored JSON (old rows, manual SQL) and never throws.
 */
export function readFormula(definition: unknown): KpiFormula | null {
  const f = (definition as { formula?: unknown } | null)?.formula as Partial<KpiFormula> | undefined;
  if (!f || typeof f !== 'object' || !KPI_KINDS.includes(f.kind as never)) return null;
  if (typeof f.scale !== 'number' || !(f.scale > 0)) return null;
  const known = (w: Weights, grain?: MeasureGrain) =>
    Object.keys(w).every((k) => {
      const x = measureOf(k);
      return !!x && (grain ? x.grain === grain : x.grain !== 'TARGET');
    });
  if (f.kind === 'COMPOSITE')
    return isWeights(f.components) ? { kind: f.kind, components: f.components, scale: f.scale } : null;
  if (!isWeights(f.numerator)) return null;
  const grain = f.kind === 'TARGET' ? ('TARGET' as const) : undefined;
  if (!known(f.numerator, grain)) return null;
  if (f.denominator !== undefined && (!isWeights(f.denominator) || !known(f.denominator, grain))) return null;
  if (f.kind === 'RATIO' && !f.denominator) return null;
  if (f.kind === 'SUM' && f.denominator) return null;
  return {
    kind: f.kind!,
    numerator: f.numerator,
    ...(f.denominator ? { denominator: f.denominator } : {}),
    scale: f.scale,
  };
}

/** Same calculation? (order of the keys does not matter; a new version for a threshold is not a changed figure) */
export function sameFormula(a: KpiFormula | null, b: KpiFormula | null): boolean {
  const flat = (f: KpiFormula | null) => {
    if (!f) return 'null';
    const w = (x?: Weights) => (x ? Object.entries(x).sort(([p], [q]) => (p < q ? -1 : 1)) : null);
    return JSON.stringify([f.kind, w(f.numerator), w(f.denominator), w(f.components), f.scale]);
  };
  return flat(a) === flat(b);
}

/** Measure keys a formula reads itself (a COMPOSITE reads its components instead). */
export const ownMeasures = (f: KpiFormula): string[] => [
  ...new Set([...Object.keys(f.numerator ?? {}), ...Object.keys(f.denominator ?? {})]),
];

export type Derived = {
  measures: string[];
  /** View keys: every one is needed, each with its own scope (§2.8) */
  requires: string[];
  /** Entitlement modules: every one must be on (a COMPOSITE leaves a component out when its module is off) */
  modules: string[];
  frozenAtClosure: boolean;
  /** Uses period measures (kpi_period_facts) */
  period: boolean;
};

/** Measures of a formula with the measures of its components (`formulas`: KPI code → formula). */
function allMeasures(f: KpiFormula, formulas: ReadonlyMap<string, KpiFormula | null>): Measure[] {
  const keys =
    f.kind === 'COMPOSITE'
      ? Object.keys(f.components ?? {}).flatMap((c) => {
          const part = formulas.get(c);
          return part && part.kind !== 'COMPOSITE' ? ownMeasures(part) : [];
        })
      : ownMeasures(f);
  return [...new Set(keys)].map(measureOf).filter((x): x is Measure => !!x);
}

/** What the server derives for a definition (§2.3): never stored, never taken from a request. */
export function derive(f: KpiFormula | null, formulas: ReadonlyMap<string, KpiFormula | null>): Derived {
  const list = f ? allMeasures(f, formulas) : [];
  const uniq = (v: string[]) => [...new Set(v)].sort();
  return {
    measures: list.map((x) => x.key),
    requires: uniq(list.map((x) => x.requires)),
    modules: uniq(list.map((x) => x.module)),
    frozenAtClosure: list.length > 0 && list.every((x) => x.frozen),
    period: list.some((x) => x.grain === 'PERIOD'),
  };
}

// ───────────────────────────── who may see a KPI (§2.2, §2.5) ─────────────────────────────

export type Viewer = {
  /** Effective permission keys (keys of a module that is off are not in it) */
  permissions: { has(key: string): boolean };
  /** Modules in effect for the organization */
  modules: { has(key: string): boolean };
  /** The person asks for their own figures: no view key needed, the module is */
  own?: boolean;
};
export type KpiAccess =
  | { allowed: true; /** COMPOSITE: components whose module is off (left out with their weight) */ leftOut: string[] }
  | { allowed: false; reason: 'MODULE' | 'PERMISSION' };

/**
 * May the viewer get this KPI? The module is asked first: when it is off the key is missing for everybody, and the
 * answer is MODULE. A COMPOSITE loses a component whose module is off for the whole organization, but it is refused
 * completely when the viewer lacks one key of a remaining component — two people never see two scores for one person.
 */
export function kpiAccess(f: KpiFormula, formulas: ReadonlyMap<string, KpiFormula | null>, v: Viewer): KpiAccess {
  const one = (x: KpiFormula): 'MODULE' | 'PERMISSION' | null => {
    const d = derive(x, formulas);
    if (!d.measures.length) return 'PERMISSION'; // nothing known about it: fail closed
    if (!d.modules.every((k) => v.modules.has(k))) return 'MODULE';
    return v.own || d.requires.every((k) => v.permissions.has(k)) ? null : 'PERMISSION';
  };
  if (f.kind !== 'COMPOSITE') {
    const reason = one(f);
    return reason ? { allowed: false, reason } : { allowed: true, leftOut: [] };
  }
  const leftOut: string[] = [];
  const codes = Object.keys(f.components ?? {});
  for (const c of codes) {
    const part = formulas.get(c);
    const reason = part && part.kind !== 'COMPOSITE' ? one(part) : 'PERMISSION';
    if (reason === 'PERMISSION') return { allowed: false, reason };
    if (reason === 'MODULE') leftOut.push(c);
  }
  return leftOut.length === codes.length ? { allowed: false, reason: 'MODULE' } : { allowed: true, leftOut };
}

// ───────────────────────────── rules for a saved formula (§2.3) ─────────────────────────────

export const WEIGHT_LIMIT = 1000;
export const MAX_PARTS = 10;
export const MAX_SCALE = 1_000_000;
export type FormulaIssue = { path: string; code: string; params?: Record<string, unknown> };
/** `formulas` = of every version that applies from the first day of the saved definition on (none = to be defined again) */
export type KpiPeer = { unit: string; active: boolean; formulas: readonly KpiFormula[] };

/** Weights are decimals with at most 4 places, so they survive JSON → numeric exactly. */
const exact = (x: number) => Math.abs(x * 10_000 - Math.round(x * 10_000)) < 1e-6;
/** Scale of a unit: a percentage is always × 100, a composite score is a weighted mean of percentages. */
export const defaultScale = (kind: KpiFormula['kind'], unit: string): number =>
  unit === 'PERCENT' && kind !== 'COMPOSITE' ? 100 : 1;

/**
 * Rules of a formula sent by an organization. `peers` = the organization's other KPIs; `dynKnown` = `field:` / `outcome:`
 * measures that exist in its visit forms and outcome master.
 */
export function formulaIssues(
  f: KpiFormula,
  o: { code: string; unit: string; peers: ReadonlyMap<string, KpiPeer>; dynKnown: ReadonlySet<string> },
): FormulaIssue[] {
  const out: FormulaIssue[] = [];
  const at = (path: string, code: string, params?: Record<string, unknown>) =>
    out.push({ path: `formula${path ? `.${path}` : ''}`, code, ...(params ? { params } : {}) });
  const allowed: Record<KpiFormula['kind'], (keyof KpiFormula)[]> = {
    SUM: ['numerator'],
    RATIO: ['numerator', 'denominator'],
    COMPOSITE: ['components'],
    TARGET: [],
  };
  // the two target figures are platform definitions: their formula is fixed
  if (f.kind === 'TARGET') return [{ path: 'formula.kind', code: 'NOT_ALLOWED', params: { kind: f.kind } }];
  for (const part of ['numerator', 'denominator', 'components'] as const) {
    if (allowed[f.kind].includes(part) && !f[part]) at(part, 'REQUIRED');
    if (!allowed[f.kind].includes(part) && f[part]) at(part, 'NOT_ALLOWED', { kind: f.kind });
  }
  if (out.length) return out;
  if (f.scale !== undefined && !(f.scale > 0 && f.scale <= MAX_SCALE && exact(f.scale)))
    at('scale', 'OUT_OF_RANGE', { max: MAX_SCALE });
  else if ((o.unit === 'PERCENT' || f.kind === 'COMPOSITE') && f.scale !== defaultScale(f.kind, o.unit))
    at('scale', 'OUT_OF_RANGE', { expected: defaultScale(f.kind, o.unit) });

  if (f.kind === 'COMPOSITE') {
    if (o.unit !== 'PERCENT') out.push({ path: 'unit', code: 'NOT_ALLOWED', params: { expected: 'PERCENT' } });
    const parts = Object.entries(f.components!);
    if (!parts.length || parts.length > MAX_PARTS) at('components', 'OUT_OF_RANGE', { min: 1, max: MAX_PARTS });
    let sum = 0;
    for (const [code, w] of parts) {
      const p = `components.${code}`;
      if (!(w >= 0 && w <= 100) || !exact(w)) at(p, 'OUT_OF_RANGE', { min: 0, max: 100, decimals: 4 });
      sum += Math.round(w * 10_000);
      const peer = code === o.code ? undefined : o.peers.get(code);
      if (!peer) at(p, code === o.code ? 'NOT_ALLOWED' : 'UNKNOWN_KPI');
      // a composite of percentages only: never another composite, a target figure or an amount
      else if (peer.unit !== 'PERCENT' || !peer.formulas.length || peer.formulas.some((x) => x.kind !== 'RATIO'))
        at(p, 'NOT_ALLOWED', { expected: 'RATIO, PERCENT' });
      else if (!peer.active) at(p, 'INACTIVE');
    }
    if (sum !== 100 * 10_000) at('components', 'SUM_NOT_100', { sum: sum / 10_000 });
    return out;
  }

  if (o.unit === 'PERCENT' && f.kind === 'SUM') at('kind', 'NOT_ALLOWED', { unit: o.unit });
  const grains = new Set<MeasureGrain>();
  for (const part of ['numerator', 'denominator'] as const) {
    const entries = Object.entries(f[part] ?? {});
    if (f[part] && (!entries.length || entries.length > MAX_PARTS))
      at(part, 'OUT_OF_RANGE', { min: 1, max: MAX_PARTS });
    for (const [key, w] of entries) {
      const p = `${part}.${key}`;
      const x = measureOf(key);
      if (!x || x.grain === 'TARGET' || (isDynMeasure(key) && !o.dynKnown.has(key))) at(p, 'UNKNOWN_MEASURE');
      else grains.add(x.grain);
      if (!(Math.abs(w) <= WEIGHT_LIMIT) || !exact(w))
        at(p, 'OUT_OF_RANGE', { min: -WEIGHT_LIMIT, max: WEIGHT_LIMIT, decimals: 4 });
    }
  }
  if (f.numerator && !Object.values(f.numerator).some((w) => w !== 0)) at('numerator', 'NO_WEIGHT');
  if (f.denominator && !Object.values(f.denominator).some((w) => w > 0)) at('denominator', 'NO_POSITIVE_WEIGHT');
  if (grains.size > 1) at('', 'MIXED_GRAIN');
  return out;
}

/**
 * A standard KPI (I.7.1) keeps its meaning: an organization changes its weights and the `field:` / `outcome:` measures,
 * not its structure. `refs` = the seeded formula and the one in the organization's definition.
 */
export function standardIssues(f: KpiFormula, refs: (KpiFormula | null | undefined)[]): FormulaIssue[] {
  if (f.kind === 'COMPOSITE') return refs.some((r) => r?.kind === 'COMPOSITE') ? [] : [fixed()];
  const shape = (w?: Weights) => {
    const keys = Object.keys(w ?? {});
    return JSON.stringify([keys.filter((k) => !isDynMeasure(k)).sort(), keys.some(isDynMeasure)]);
  };
  const ok = refs.some(
    (r) =>
      r &&
      r.kind === f.kind &&
      r.scale === f.scale &&
      shape(r.numerator) === shape(f.numerator) &&
      shape(r.denominator) === shape(f.denominator),
  );
  return ok ? [] : [fixed()];
}
const fixed = (): FormulaIssue => ({ path: 'formula', code: 'STANDARD_FORMULA' });

/** Thresholds follow the direction: UP good > warn, DOWN good < warn, NONE has none. */
export function thresholdIssues(t: KpiThresholds | null | undefined, direction: KpiDirection): FormulaIssue[] {
  if (!t) return [];
  if (direction === 'NONE') return [{ path: 'thresholds', code: 'NOT_ALLOWED', params: { direction } }];
  return (direction === 'UP' ? t.good > t.warn : t.good < t.warn)
    ? []
    : [{ path: 'thresholds', code: 'WRONG_ORDER', params: { direction } }];
}

/** "Planned" side of a KPI used as a target type (`definition.plannedSource`, §2.5): the formula of each source. */
export const PLANNED_SOURCES: Readonly<Record<string, KpiFormula>> = {
  PLANNED_VISITS: { kind: 'SUM', numerator: { planned_visits: 1 }, scale: 1 },
  PLANNED_ACTIVITIES: { kind: 'SUM', numerator: { planned_activities: 1 }, scale: 1 },
  CUSTOMERS_PLANNED_PCT: {
    kind: 'RATIO',
    numerator: { coverage_planned: 1 },
    denominator: { coverage_due: 1 },
    scale: 100,
  },
};
