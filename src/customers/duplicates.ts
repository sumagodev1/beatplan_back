/**
 * Customer duplicate detection (PHASE7_CONTRACT §4 / §11.5, exit criterion 2) — the SAME rules as the mobile offline
 * pre-check (beatplan_mobileapp src/core/customers/duplicates.ts), so the phone and the server agree:
 *  - exact: phone (digits, last 10), tax ID (letters + digits, upper case), code (trimmed, upper case);
 *  - fuzzy: Sørensen–Dice similarity of the normalized names (character bigrams) ≥ threshold AND both points known AND
 *    distance ≤ radius (default 200 m, inclusive).
 * Pure functions; the SQL prefilter (exact keys + bounding box of the radius) lives in the customers service.
 */
import { distanceM } from '../geo/geo.js';

export type MatchKind = 'phone' | 'taxId' | 'code' | 'name';
export type DuplicateCandidate = {
  id: string;
  name: string;
  code: string | null;
  distanceM: number | null;
  score: number;
  matchedOn: MatchKind[];
};
export type DuplicateProbe = {
  id?: string | null;
  name: string;
  phone?: string | null;
  taxId?: string | null;
  code?: string | null;
  lat?: number | null;
  lng?: number | null;
  /** Accuracy of the point (m). A point less precise than the radius (geocoded PIN / city centroid) never feeds the
   * name-within-radius test (review M3); null = unknown, treated as precise (GPS capture, typed coordinates). */
  locationAccuracyM?: number | null;
};
/** Candidate as answered to a caller (review H1): out-of-scope candidates are redacted. */
export type PublicCandidate = Omit<DuplicateCandidate, 'id' | 'name' | 'score'> & {
  id: string | null;
  name: string | null;
  score: number | null;
  outOfScope: boolean;
};
/** A point too coarse for the radius test. */
export const coarsePoint = (p: { locationAccuracyM?: number | null }, radiusM: number) =>
  typeof p.locationAccuracyM === 'number' && p.locationAccuracyM > radiusM;
export type DuplicateRow = DuplicateProbe & { id: string; code: string | null };
export type DuplicateRules = { radiusM: number; nameThreshold: number; fuzzyName: boolean };
export const DEFAULT_DUPLICATE_RULES: DuplicateRules = { radiusM: 200, nameThreshold: 0.8, fuzzyName: true };

/** Effective policy `customer` section → rules (missing / invalid values fall back to the defaults). */
export function duplicateRules(customerPolicy: Record<string, unknown> | null | undefined): DuplicateRules {
  const p = customerPolicy ?? {};
  const n = (v: unknown, lo: number, hi: number, d: number) =>
    typeof v === 'number' && Number.isFinite(v) && v >= lo && v <= hi ? v : d;
  return {
    radiusM: n(p.duplicateRadiusM, 1, 5000, DEFAULT_DUPLICATE_RULES.radiusM),
    nameThreshold: n(p.duplicateNameThreshold, 0.1, 1, DEFAULT_DUPLICATE_RULES.nameThreshold),
    fuzzyName: p.fuzzyNameMatch !== false,
  };
}

/** Contacts one customer may hold: policy `customer.maxContacts` (1..20, default 5 — 2026-12-17). */
export const DEFAULT_MAX_CONTACTS = 5;
export const MAX_CONTACTS_CEILING = 20;
export function maxContacts(customerPolicy: Record<string, unknown> | null | undefined): number {
  const v = (customerPolicy ?? {}).maxContacts;
  return typeof v === 'number' && Number.isInteger(v) && v >= 1 && v <= MAX_CONTACTS_CEILING ? v : DEFAULT_MAX_CONTACTS;
}

export function normalizePhone(v: string | null | undefined): string | null {
  const d = (v ?? '').replace(/\D/g, '');
  return d.length >= 6 ? d.slice(-10) : null;
}
export function normalizeTaxId(v: string | null | undefined): string | null {
  const s = (v ?? '').replace(/[^0-9a-z]/gi, '').toUpperCase();
  return s || null;
}
export function normalizeCode(v: string | null | undefined): string | null {
  const s = (v ?? '').trim().toUpperCase();
  return s || null;
}
/** Lower case, punctuation removed, spaces collapsed (Devanagari letters and marks kept). */
export function normalizeName(v: string | null | undefined): string {
  return (v ?? '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\p{M}]+/gu, ' ')
    .trim()
    .replace(/\s+/g, ' ');
}

function bigrams(s: string): Map<string, number> {
  const m = new Map<string, number>();
  const chars = Array.from(s);
  for (let i = 0; i < chars.length - 1; i++) {
    const g = chars[i]! + chars[i + 1]!;
    m.set(g, (m.get(g) ?? 0) + 1);
  }
  return m;
}

/** Sørensen–Dice coefficient on character bigrams of the normalized names, spaces removed (0…1; identical = 1). */
export function nameSimilarity(a: string, b: string): number {
  const x = normalizeName(a).replace(/ /g, '');
  const y = normalizeName(b).replace(/ /g, '');
  if (!x || !y) return 0;
  if (x === y) return 1;
  const lx = Array.from(x).length;
  const ly = Array.from(y).length;
  if (lx < 2 || ly < 2) return 0;
  const gx = bigrams(x);
  const gy = bigrams(y);
  let overlap = 0;
  for (const [g, c] of gx) overlap += Math.min(c, gy.get(g) ?? 0);
  return (2 * overlap) / (lx - 1 + ly - 1);
}

const hasPoint = (p: { lat?: number | null; lng?: number | null }): p is { lat: number; lng: number } =>
  typeof p.lat === 'number' && typeof p.lng === 'number' && Number.isFinite(p.lat) && Number.isFinite(p.lng);

/**
 * Candidates for `probe` among `rows` (rows must already be the ACTIVE customers; the probe itself — same id — is
 * skipped). Exact matches score 1, fuzzy name matches their similarity (2 decimals). Sorted: exact first, then score,
 * then distance. `limit` caps the list.
 */
export function findDuplicates(
  probe: DuplicateProbe,
  rows: readonly DuplicateRow[],
  rules: DuplicateRules = DEFAULT_DUPLICATE_RULES,
  limit = 10,
): DuplicateCandidate[] {
  const phone = normalizePhone(probe.phone);
  const tax = normalizeTaxId(probe.taxId);
  const code = normalizeCode(probe.code);
  const out: DuplicateCandidate[] = [];
  for (const r of rows) {
    if (probe.id && r.id === probe.id) continue;
    const matchedOn: MatchKind[] = [];
    if (phone && normalizePhone(r.phone) === phone) matchedOn.push('phone');
    if (tax && normalizeTaxId(r.taxId) === tax) matchedOn.push('taxId');
    if (code && normalizeCode(r.code) === code) matchedOn.push('code');
    const dist = hasPoint(probe) && hasPoint(r) ? distanceM(probe.lat, probe.lng, r.lat, r.lng) : null;
    let score = matchedOn.length ? 1 : 0;
    const precise = !coarsePoint(probe, rules.radiusM) && !coarsePoint(r, rules.radiusM);
    if (rules.fuzzyName && precise && dist !== null && dist <= rules.radiusM) {
      const sim = nameSimilarity(probe.name, r.name);
      if (sim >= rules.nameThreshold) {
        matchedOn.push('name');
        score = Math.max(score, sim);
      }
    }
    if (!matchedOn.length) continue;
    out.push({
      id: r.id,
      name: r.name,
      code: r.code ?? null,
      distanceM: dist === null ? null : Math.round(dist),
      score: Math.round(score * 100) / 100,
      matchedOn,
    });
  }
  const exact = (c: DuplicateCandidate) => (c.matchedOn.some((m) => m !== 'name') ? 1 : 0);
  return out
    .sort((a, b) => exact(b) - exact(a) || b.score - a.score || (a.distanceM ?? Infinity) - (b.distanceM ?? Infinity))
    .slice(0, limit);
}

/**
 * In-memory index of the active customers for bulk work (imports): exact-key maps + a lat/lng grid whose cells are
 * at least the radius wide, so a probe only compares the 3 × 3 cells around it. Rows added during the pass are found
 * by later rows (in-file duplicates).
 */
export class DuplicateIndex {
  private readonly byPhone = new Map<string, DuplicateRow[]>();
  private readonly byTax = new Map<string, DuplicateRow[]>();
  private readonly byCode = new Map<string, DuplicateRow[]>();
  private readonly grid = new Map<string, DuplicateRow[]>();
  /** Latitude cell size in degrees (≥ the radius) */
  private readonly cell: number;

  constructor(radiusM: number) {
    this.cell = Math.max(0.0005, (radiusM * 1.05) / 111_000);
  }

  get size() {
    let n = 0;
    for (const v of this.byCode.values()) n += v.length;
    return n;
  }

  /** Longitude cells are 3 × wider (a degree of longitude is ≥ 1/3 of a degree of latitude up to 70° latitude). */
  private key(lat: number, lng: number, dLat = 0, dLng = 0) {
    return `${Math.floor(lat / this.cell) + dLat}:${Math.floor(lng / (this.cell * 3)) + dLng}`;
  }

  private push(m: Map<string, DuplicateRow[]>, k: string | null, r: DuplicateRow) {
    if (!k) return;
    const l = m.get(k);
    if (l) l.push(r);
    else m.set(k, [r]);
  }

  add(r: DuplicateRow) {
    this.push(this.byPhone, normalizePhone(r.phone), r);
    this.push(this.byTax, normalizeTaxId(r.taxId), r);
    this.push(this.byCode, normalizeCode(r.code) ?? `#${r.id}`, r);
    if (hasPoint(r)) this.push(this.grid, this.key(r.lat, r.lng), r);
  }

  find(probe: DuplicateProbe, rules: DuplicateRules, limit = 10): DuplicateCandidate[] {
    const pool = new Map<string, DuplicateRow>();
    const take = (l: DuplicateRow[] | undefined) => l?.forEach((r) => pool.set(r.id, r));
    const p = normalizePhone(probe.phone);
    const t = normalizeTaxId(probe.taxId);
    const c = normalizeCode(probe.code);
    if (p) take(this.byPhone.get(p));
    if (t) take(this.byTax.get(t));
    if (c) take(this.byCode.get(c));
    if (rules.fuzzyName && hasPoint(probe))
      for (let i = -1; i <= 1; i++)
        for (let j = -1; j <= 1; j++) take(this.grid.get(this.key(probe.lat, probe.lng, i, j)));
    return pool.size ? findDuplicates(probe, [...pool.values()], rules, limit) : [];
  }
}
