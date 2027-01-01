/**
 * Simulator re-test (notification texts): what a template prints is never a raw code or an ISO date. Producers send
 * codes + ISO days / instants (the data stays machine-readable in `notifications.data`); the pipeline turns them into
 * the recipient's words here:
 * - `labelCodes` (language-neutral): state / status / action codes → the workflow's labels (organization data),
 *   status codes without a workflow → the `status_<code>` terminology term, `kind` → the term of that name,
 *   `{ master, code }` → the master value's labels;
 * - `formatVars` (per recipient language): label objects → that language (else English), ISO days → the organization
 *   date format, ISO instants → date + time in the organization time zone, any code left in a code-valued variable →
 *   words ("CARRY_FORWARD_LIMIT" → "Carry forward limit"), platforms / channels → their product names, a `Figure`
 *   (a number in a KPI unit) → the number in the organization's style with the unit in the recipient's words.
 */
export type Labels = Record<string, string>;

export interface LabelLookup {
  state(workflowKey: string, code: string): Labels | undefined;
  action(workflowKey: string, code: string): Labels | undefined;
  term(key: string): Labels | undefined;
  master(list: string, code: string): Labels | undefined;
}

export interface FormatContext {
  locale: string;
  /** Organization date format (DATE_FORMATS) */
  dateFormat: string;
  /** Organization time format (TIME_FORMATS) */
  timeFormat: string;
  timezone: string;
  /** Organization currency (ISO 4217): money figures (`Figure` of unit CURRENCY) */
  currency?: string;
}

export const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;
export const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})$/;
/** A machine code: SNAKE_UPPER or snake_lower, no spaces. */
const CODE = /^(?:[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)*|[a-z][a-z0-9]*(?:_[a-z0-9]+)*)$/;
const STATE_VARS = new Set(['status', 'state']);
/** Variables whose value is a code when a producer sends one (rendered as words if no label was found). */
const CODE_VARS = new Set(['status', 'state', 'action', 'kind', 'reason', 'metric']);
/** Product names (not translated). */
const PRODUCT_NAMES: Record<string, Record<string, string>> = {
  platform: { ios: 'iOS', android: 'Android', web: 'Web' },
  channel: { IN_APP: 'In-app', PUSH: 'Push', EMAIL: 'E-mail', SMS: 'SMS', WHATSAPP: 'WhatsApp' },
};

const isLabels = (v: unknown): v is Labels =>
  !!v && typeof v === 'object' && !Array.isArray(v) && typeof (v as Labels).en === 'string';

/** `{ from, to }` ISO days: a period ("29/12/2026" when one day, else "29/12/2026 – 31/12/2026"). */
const isPeriod = (v: unknown): v is { from: string; to: string } =>
  !!v &&
  typeof v === 'object' &&
  typeof (v as { from?: unknown }).from === 'string' &&
  typeof (v as { to?: unknown }).to === 'string' &&
  ISO_DAY.test((v as { from: string }).from) &&
  ISO_DAY.test((v as { to: string }).to);

/** "CARRY_FORWARD_LIMIT" / "cancel_approved" → "Carry forward limit" / "Cancel approved". */
export function humanizeCode(code: string): string {
  const s = code.replace(/_/g, ' ').toLowerCase();
  return s.charAt(0).toUpperCase() + s.slice(1);
}

/** Codes → label objects (language-neutral; run once per request). */
export function labelCodes(data: Record<string, unknown>, lookup: LabelLookup): Record<string, unknown> {
  const out: Record<string, unknown> = { ...data };
  const wf = typeof data.workflowKey === 'string' ? data.workflowKey : (data.entityKey as string | undefined);
  for (const [k, v] of Object.entries(data)) {
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      const ref = v as { master?: unknown; code?: unknown };
      if (typeof ref.master === 'string' && typeof ref.code === 'string')
        out[k] = lookup.master(ref.master, ref.code) ?? { en: humanizeCode(ref.code) };
      continue;
    }
    if (typeof v !== 'string' || !CODE.test(v)) continue;
    let l: Labels | undefined;
    if (STATE_VARS.has(k)) l = (wf && lookup.state(wf, v)) || lookup.term(`status_${v.toLowerCase()}`);
    else if (k === 'action') l = wf ? lookup.action(wf, v) : undefined;
    else if (k === 'kind') l = lookup.term(v.toLowerCase());
    if (l) out[k] = l;
  }
  return out;
}

const pad = (n: number) => String(n).padStart(2, '0');

/** YYYY-MM-DD → the organization date format (month names in the recipient's language for "DD MMM YYYY"). */
export function formatDay(day: string, ctx: Pick<FormatContext, 'dateFormat' | 'locale'>): string {
  const [y, m, d] = day.split('-');
  if (!y || !m || !d) return day;
  return ctx.dateFormat.replace(/YYYY|MMM|MM|DD/g, (t) => {
    if (t === 'YYYY') return y;
    if (t === 'MM') return m;
    if (t === 'DD') return d;
    return new Intl.DateTimeFormat(`${ctx.locale}-IN`, { month: 'short', timeZone: 'UTC' }).format(
      new Date(Date.UTC(Number(y), Number(m) - 1, 1)),
    );
  });
}

/** HH:MM (24 hours) → the organization time format. */
export function formatClock(time: string, ctx: Pick<FormatContext, 'timeFormat'>): string {
  const [hour, minute] = time.split(':');
  if (ctx.timeFormat !== 'hh:mm A' || !hour || !minute) return time;
  const h = Number(hour);
  return `${pad(h % 12 || 12)}:${minute} ${h < 12 ? 'AM' : 'PM'}`;
}

/** ISO instant → "date time" in the organization time zone and formats. */
export function formatInstant(iso: string | Date, ctx: FormatContext): string {
  const at = iso instanceof Date ? iso : new Date(iso);
  if (Number.isNaN(at.getTime())) return String(iso);
  const p = new Intl.DateTimeFormat('en-GB', {
    timeZone: ctx.timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  })
    .formatToParts(at)
    .reduce<Record<string, string>>((a, x) => ({ ...a, [x.type]: x.value }), {});
  return `${formatDay(`${p.year}-${p.month}-${p.day}`, ctx)} ${formatClock(`${p.hour}:${p.minute}`, ctx)}`;
}

/** Variables in the recipient's language and the organization's formats (run per recipient language). */
export function formatVars(data: Record<string, unknown>, ctx: FormatContext): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(data)) {
    if (isLabels(v)) out[k] = typeof v[ctx.locale] === 'string' && v[ctx.locale] ? v[ctx.locale] : v.en;
    else if (isFigure(v)) out[k] = formatFigure(v, ctx);
    else if (isPeriod(v))
      out[k] = v.from === v.to ? formatDay(v.from, ctx) : `${formatDay(v.from, ctx)} – ${formatDay(v.to, ctx)}`;
    else if (v instanceof Date) out[k] = formatInstant(v, ctx);
    else if (typeof v !== 'string') out[k] = v;
    else if (ISO_DAY.test(v)) out[k] = formatDay(v, ctx);
    else if (ISO_INSTANT.test(v)) out[k] = formatInstant(v, ctx);
    else if (PRODUCT_NAMES[k]) out[k] = PRODUCT_NAMES[k][v] ?? PRODUCT_NAMES[k][v.toLowerCase()] ?? v;
    else if (CODE_VARS.has(k) && CODE.test(v)) out[k] = humanizeCode(v);
    else out[k] = v;
  }
  return out;
}

/** The device a sign-in came from, without repeating the platform ("Pixel 8 (Android)", "iOS"). */
export function deviceLabel(platform: unknown, model: unknown): string {
  const p = typeof platform === 'string' ? (PRODUCT_NAMES.platform?.[platform.toLowerCase()] ?? platform) : '';
  const m = typeof model === 'string' ? model.trim() : '';
  if (!m || m.toLowerCase() === p.toLowerCase()) return p;
  return p ? `${m} (${p})` : m;
}

/** "Shop A" / "Shop A +2" — a notification always names what was assigned. */
export function assignmentName(names: string[]): string {
  const first = names.find((n) => !!n) ?? '';
  return names.length > 1 ? `${first} +${names.length - 1}` : first;
}

/** "₹1,234.50" (unknown currency codes: "XYZ 1,234.50"); `rounding` as in `Figure`. */
export function money(currency: string, amount: number, rounding?: 'floor' | 'ceil'): string {
  const roundingMode = rounding ?? 'halfExpand';
  try {
    return new Intl.NumberFormat('en-IN', { style: 'currency', currency, roundingMode }).format(amount);
  } catch {
    const n = amount.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2, roundingMode });
    return `${currency} ${n}`;
  }
}

/**
 * A number in a unit, as a producer sends it (P11-B190): `unit` is a KPI unit (`KpiUnit`: CURRENCY, COUNT, PERCENT,
 * DISTANCE in km, DURATION in minutes) or null, then the number is plain with `unitText` (the organization's own unit
 * text) after it. `rounding` says which way the last digit goes: a figure that is below another must never be shown as
 * reaching it ("100% of 100%"), so the smaller one goes down and the larger one up.
 */
export type Figure = { figure: number; unit: string | null; unitText?: string; rounding?: 'floor' | 'ceil' };
const isFigure = (v: unknown): v is Figure =>
  !!v && typeof v === 'object' && !Array.isArray(v) && typeof (v as Figure).figure === 'number';

/**
 * Unit words of notices per language: exactly the phone's (`insights.unit.*` of beatplan_mobileapp, the words of its
 * targets screen and KPI tiles), so a notice and the screen read the same. A language without words here uses English.
 */
const UNIT_WORDS: Record<
  string,
  { percent: string; distance: string; duration: string; minutes: string; underMinute: string }
> = {
  en: {
    percent: '{n} %',
    distance: '{n} km',
    duration: '{h} h {m} min',
    minutes: '{m} min',
    underMinute: 'less than 1 min',
  },
  hi: {
    percent: '{n} %',
    distance: '{n} कि.मी.',
    duration: '{h} घंटे {m} मिनट',
    minutes: '{m} मिनट',
    underMinute: '1 मिनट से कम',
  },
  mr: {
    percent: '{n} %',
    distance: '{n} कि.मी.',
    duration: '{h} तास {m} मिनिटे',
    minutes: '{m} मिनिटे',
    underMinute: '1 मिनिटापेक्षा कमी',
  },
};
const fill = (text: string, v: Record<string, string>) => text.replace(/\{(\w)\}/g, (_, k: string) => v[k] ?? '');
/** Digits after the point by unit: those of the report cells (contracts/insights.ts, report column types) */
const DIGITS: Record<string, number> = { CURRENCY: 2, PERCENT: 2, DISTANCE: 2, DURATION: 0, COUNT: 2 };

function digits(n: number, max: number, rounding: Figure['rounding']): string {
  return new Intl.NumberFormat('en-IN', {
    maximumFractionDigits: max,
    roundingMode: rounding ?? 'halfExpand',
  }).format(n);
}

/** A `Figure` in the recipient's language and the organization's number style ("38.5 km", "2 h 5 min", "₹1,200.00"). */
export function formatFigure(f: Figure, ctx: Pick<FormatContext, 'locale' | 'currency'>): string {
  const words = UNIT_WORDS[ctx.locale] ?? UNIT_WORDS.en!;
  const max = DIGITS[f.unit ?? ''] ?? 2;
  switch (f.unit) {
    case 'CURRENCY':
      return ctx.currency ? money(ctx.currency, f.figure, f.rounding) : digits(f.figure, max, f.rounding);
    case 'PERCENT':
      return fill(words.percent, { n: digits(f.figure, max, f.rounding) });
    case 'DISTANCE':
      return fill(words.distance, { n: digits(f.figure, max, f.rounding) });
    case 'DURATION': {
      // as the phone: whole minutes; under an hour only minutes, else hours and minutes
      const total = Number(digits(f.figure, 0, f.rounding).replace(/,/g, ''));
      // as the phone (`insights.unit.underMinute`): some time, but no whole minute to show; an exact 0 stays "0 min"
      if (f.figure > 0 && total === 0) return words.underMinute;
      const h = Math.trunc(Math.abs(total) / 60);
      const m = String(Math.abs(total) % 60);
      const text = h ? fill(words.duration, { h: digits(h, 0, undefined), m }) : fill(words.minutes, { m });
      return total < 0 ? `-${text}` : text;
    }
    case 'COUNT':
      return digits(f.figure, max, f.rounding);
    default:
      return [digits(f.figure, max, f.rounding), f.unitText?.trim()].filter(Boolean).join(' ');
  }
}
