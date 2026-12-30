import type { z } from 'zod';
import {
  VISIT_ACTION_MAX_DOCUMENTS,
  VISIT_ACTION_MAX_PHOTOS,
  VisitActionPayload,
  VisitUpdatePayload,
} from '../contracts/records.js';

/** Fields of a published form or of the organization's own visit fields, as far as they are needed here. */
export type KeptField = { key: string; type: string; maxFiles?: number; maxRows?: number; fields?: KeptField[] };
export type KeptPayload = {
  payload: Record<string, unknown>;
  /** names of what was sent and not stored; a name we do not know is only counted as `*` (it could say anything) */
  notStored: string[];
};

const obj = (v: unknown): Record<string, unknown> =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
const FILE_ID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const MAX_TEXT = 10_000;
const MAX_SIGNATURE = 200_000;
const MAX_ROWS = 200;
const MAX_NAMES = 50;
/** Names a visit operation can have by its contract, whichever operation it is */
const KNOWN = new Set([...Object.keys(VisitActionPayload.shape), ...Object.keys(VisitUpdatePayload.shape)]);
/** int4: a larger number is no form version */
const MAX_VERSION = 2_147_483_647;

/** Text that PostgreSQL can store: no NUL, no half of a surrogate pair. */
export const storable = (s: string): string => s.replaceAll('\u0000', '').replace(/\p{Surrogate}/gu, '\ufffd');
export const formVersionOf = (v: unknown): number | null =>
  typeof v === 'number' && Number.isInteger(v) && v >= 1 && v <= MAX_VERSION ? v : null;
/** The distinct, well-formed file ids of a value, at most `max`. */
export const fileIds = (v: unknown, max: number): string[] => {
  const out = new Set<string>();
  for (const x of Array.isArray(v) ? v : [v]) {
    if (out.size >= max) break;
    if (typeof x === 'string' && FILE_ID.test(x)) out.add(x.toLowerCase());
  }
  return [...out];
};

const num = (v: unknown): number | null => {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() ? Number(v) : NaN;
  return Number.isFinite(n) ? n : null;
};
const scalar = (v: unknown, max = MAX_TEXT): string | number | boolean | undefined =>
  typeof v === 'string'
    ? storable(v).slice(0, max)
    : typeof v === 'boolean' || (typeof v === 'number' && Number.isFinite(v))
      ? v
      : undefined;

/** Answers by the fields of their schema; a position always has the shape { lat, lng, accuracy }. */
export function keptAnswers(fields: readonly KeptField[], raw: unknown): Record<string, unknown> {
  const values = obj(raw);
  const out: Record<string, unknown> = {};
  for (const f of fields) {
    if (f.type === 'section' || !Object.hasOwn(values, f.key)) continue;
    const v = values[f.key];
    let kept: unknown;
    if (f.type === 'geo') {
      const [lat, lng, accuracy] = [num(obj(v).lat), num(obj(v).lng), num(obj(v).accuracy)];
      if (lat !== null && lng !== null) kept = { lat, lng, ...(accuracy !== null ? { accuracy } : {}) };
    } else if (f.type === 'repeat') {
      if (Array.isArray(v) && f.fields)
        kept = v.slice(0, Math.min(f.maxRows ?? MAX_ROWS, MAX_ROWS)).map((row) => keptAnswers(f.fields!, row));
    } else if (f.type === 'photo' || f.type === 'file') {
      const max = f.maxFiles ?? (f.type === 'photo' ? 5 : 1);
      const list = (Array.isArray(v) ? v : [v]).filter((x): x is string => typeof x === 'string' && x.length <= 1024);
      kept = list.slice(0, max).map(storable);
    } else if (Array.isArray(v)) {
      kept = v.slice(0, 500).flatMap((x) => scalar(x) ?? []);
    } else kept = scalar(v, f.type === 'signature' ? MAX_SIGNATURE : MAX_TEXT);
    if (kept !== undefined) out[f.key] = kept;
  }
  return out;
}

/** Names of the answers that `keptAnswers` left out, below `path`: names only, never what was answered. */
export function leftOut(
  path: string,
  raw: unknown,
  kept: Record<string, unknown>,
  fields: readonly KeptField[],
): string[] {
  const known = new Set(fields.map((f) => f.key));
  return Object.entries(obj(raw))
    .filter(([k, v]) => v !== null && v !== undefined && v !== '' && !Object.hasOwn(kept, k))
    .map(([k]) => `${path}.${known.has(k) ? k : '*'}`);
}

/** Strings inside a value of a known field, storable; what is nested deeper than any known field is left out. */
function readable(v: unknown, depth = 0): unknown {
  if (typeof v === 'string') return storable(v);
  if (!v || typeof v !== 'object') return v;
  if (depth >= 4) return undefined;
  if (Array.isArray(v)) return v.slice(0, 500).map((x) => readable(x, depth + 1));
  return Object.fromEntries(Object.entries(v).map(([k, x]) => [storable(k), readable(x, depth + 1)]));
}

/**
 * P11-C49: what is stored of refused work. Only the fields that the operation has by its contract, each in its own
 * shape: whatever a phone sends, the record can be written, and every position in it is one the retention knows.
 */
export function keptPayload(
  op: string,
  raw: unknown,
  schemas: { form: readonly KeptField[] | null; custom: readonly KeptField[] },
): KeptPayload {
  const sent = obj(raw);
  const shape = (op === 'UPDATE' ? VisitUpdatePayload : VisitActionPayload).shape as Record<string, z.ZodType>;
  const payload: Record<string, unknown> = {};
  const notStored: string[] = [];
  for (const key of Object.keys(sent)) {
    const value = sent[key];
    if (value === undefined || value === null) continue;
    const field = Object.hasOwn(shape, key) ? shape[key] : undefined;
    let kept: unknown;
    if (!field) kept = undefined;
    else if (key === 'photoFileIds') kept = fileIds(value, VISIT_ACTION_MAX_PHOTOS);
    else if (key === 'documentFileIds') kept = fileIds(value, VISIT_ACTION_MAX_DOCUMENTS);
    else if (key === 'signatureFileId') kept = fileIds(value, 1)[0];
    else if (key === 'customData') {
      const own = keptAnswers(schemas.custom, value);
      notStored.push(...leftOut(key, value, own, schemas.custom));
      kept = own;
    } else if (key === 'form') {
      const f = obj(value);
      const version = formVersionOf(f.formVersion);
      const known = typeof f.formKey === 'string' && version !== null && schemas.form;
      const values = known ? keptAnswers(known, f.values) : {};
      if (known) kept = { formKey: storable(f.formKey as string), formVersion: version, values };
      notStored.push(...leftOut(key, f.values, values, schemas.form ?? []));
    } else {
      const v = readable(value);
      const parsed = field.safeParse(v);
      if (parsed.success) kept = parsed.data;
      // too long or partly unreadable: the part that can be read
      else if (typeof v === 'string')
        kept = [2000, 500, 64].map((n) => v.slice(0, n)).find((x) => field.safeParse(x).success);
      else if (Array.isArray(v)) kept = v.filter((x) => field.safeParse([x]).success).slice(0, 20);
    }
    if (kept === undefined) notStored.push(KNOWN.has(key) ? key : '*');
    else payload[key] = kept;
  }
  return { payload, notStored: [...new Set(notStored)].slice(0, MAX_NAMES).map((n) => storable(n).slice(0, 128)) };
}
