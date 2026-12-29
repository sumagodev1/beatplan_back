/**
 * Simulator re-test (notification texts): what a template prints is never a raw code or an ISO date. Producers send
 * codes + ISO days / instants (the data stays machine-readable in `notifications.data`); the pipeline turns them into
 * the recipient's words here:
 * - `labelCodes` (language-neutral): state / status / action codes → the workflow's labels (organization data),
 *   status codes without a workflow → the `status_<code>` terminology term, `kind` → the term of that name,
 *   `{ master, code }` → the master value's labels;
 * - `formatVars` (per recipient language): label objects → that language (else English), ISO days → the organization
 *   date format, ISO instants → date + time in the organization time zone, any code left in a code-valued variable →
 *   words ("CARRY_FORWARD_LIMIT" → "Carry forward limit"), platforms / channels → their product names.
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

/** "₹1,234.50" (unknown currency codes: "XYZ 1,234.50"). */
export function money(currency: string, amount: number): string {
  try {
    return new Intl.NumberFormat('en-IN', { style: 'currency', currency }).format(amount);
  } catch {
    return `${currency} ${amount.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  }
}
