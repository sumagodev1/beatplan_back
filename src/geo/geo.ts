/**
 * Shared geo module (PHASE7_CONTRACT §3): pure TypeScript (the embedded PostgreSQL has no PostGIS — decision
 * 2026-12-16). GeoJSON order is [lng, lat]. Distances on a sphere (R = 6 371 000 m, as the mobile app); polygon tests are planar in
 * lat/lng, which is exact enough for territory / geofence sizes (no antimeridian crossing in India).
 */

import { attrOf, scanXml, XmlScanError, xmlDecode } from '../common/parse-worker/xml-scan.js';

export type Position = [number, number]; // [lng, lat]
export type Ring = Position[];
export type PolygonCoords = Ring[]; // outer ring + holes
export type GeoPolygon = { type: 'Polygon'; coordinates: PolygonCoords };
export type GeoMultiPolygon = { type: 'MultiPolygon'; coordinates: PolygonCoords[] };
export type AreaGeometry = GeoPolygon | GeoMultiPolygon;
export type BBox = { minLat: number; minLng: number; maxLat: number; maxLng: number };
export type GeoIssue = { code: string; params?: Record<string, unknown> };

const R = 6_371_000;
const rad = (d: number) => (d * Math.PI) / 180;

/** Great-circle distance in metres (haversine). */
export function distanceM(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const dLat = rad(lat2 - lat1);
  const dLng = rad(lng2 - lng1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(rad(lat1)) * Math.cos(rad(lat2)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(a)));
}

/** Bounding box of a circle (for the lat/lng prefilter of nearby searches). */
export function circleBBox(lat: number, lng: number, radiusM: number): BBox {
  const dLat = (radiusM / R) * (180 / Math.PI);
  const dLng = dLat / Math.max(0.01, Math.cos(rad(lat)));
  return { minLat: lat - dLat, maxLat: lat + dLat, minLng: lng - dLng, maxLng: lng + dLng };
}

export function polygonsOf(g: AreaGeometry): PolygonCoords[] {
  return g.type === 'Polygon' ? [g.coordinates] : g.coordinates;
}

export function bboxOf(g: AreaGeometry): BBox {
  const b = { minLat: 90, minLng: 180, maxLat: -90, maxLng: -180 };
  for (const p of polygonsOf(g))
    for (const [lng, lat] of p[0] ?? []) {
      if (lat < b.minLat) b.minLat = lat;
      if (lat > b.maxLat) b.maxLat = lat;
      if (lng < b.minLng) b.minLng = lng;
      if (lng > b.maxLng) b.maxLng = lng;
    }
  return b;
}

export const inBBox = (b: BBox, lat: number, lng: number) =>
  lat >= b.minLat && lat <= b.maxLat && lng >= b.minLng && lng <= b.maxLng;

/** Ray casting; points on an edge count as inside. */
export function pointInRing(lat: number, lng: number, ring: Ring): boolean {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i]!;
    const [xj, yj] = ring[j]!;
    if (onSegment(lng, lat, xi, yi, xj, yj)) return true;
    if (yi > lat !== yj > lat && lng < ((xj - xi) * (lat - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

function onSegment(px: number, py: number, ax: number, ay: number, bx: number, by: number): boolean {
  const cross = (bx - ax) * (py - ay) - (by - ay) * (px - ax);
  if (Math.abs(cross) > 1e-12) return false;
  return (
    px >= Math.min(ax, bx) - 1e-12 &&
    px <= Math.max(ax, bx) + 1e-12 &&
    py >= Math.min(ay, by) - 1e-12 &&
    py <= Math.max(ay, by) + 1e-12
  );
}

export function pointInPolygon(lat: number, lng: number, poly: PolygonCoords): boolean {
  if (!poly[0] || !pointInRing(lat, lng, poly[0])) return false;
  for (const hole of poly.slice(1)) if (pointInRing(lat, lng, hole) && !onRingEdge(lat, lng, hole)) return false;
  return true;
}

function onRingEdge(lat: number, lng: number, ring: Ring): boolean {
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++)
    if (onSegment(lng, lat, ring[i]![0], ring[i]![1], ring[j]![0], ring[j]![1])) return true;
  return false;
}

export function pointInGeometry(lat: number, lng: number, g: AreaGeometry): boolean {
  return polygonsOf(g).some((p) => pointInPolygon(lat, lng, p));
}

/** Area in km² (spherical excess approximation per ring, holes subtracted). */
export function areaKm2(g: AreaGeometry): number {
  let total = 0;
  for (const p of polygonsOf(g)) {
    p.forEach((ring, i) => {
      const a = Math.abs(ringArea(ring));
      total += i === 0 ? a : -a;
    });
  }
  return Math.round((total / 1e6) * 1000) / 1000;
}

function ringArea(ring: Ring): number {
  let s = 0;
  for (let i = 0; i < ring.length - 1; i++) {
    const [x1, y1] = ring[i]!;
    const [x2, y2] = ring[i + 1]!;
    s += rad(x2 - x1) * (2 + Math.sin(rad(y1)) + Math.sin(rad(y2)));
  }
  return (s * R * R) / 2;
}

export function vertexCount(g: AreaGeometry): number {
  return polygonsOf(g).reduce((n, p) => n + p.reduce((m, r) => m + Math.max(0, r.length - 1), 0), 0);
}

// ───────────────────────────── validation ─────────────────────────────

const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

/** Positions of the raw input (closing duplicates not counted) — computed before any per-ring work (review M7). */
function rawVertexCount(polys: unknown[]): number {
  let n = 0;
  for (const p of polys) {
    if (!Array.isArray(p)) continue;
    for (const r of p as unknown[]) {
      if (!Array.isArray(r)) continue;
      const a = r[0] as unknown;
      const z = r[r.length - 1] as unknown;
      const closed = r.length > 1 && Array.isArray(a) && Array.isArray(z) && a[0] === z[0] && a[1] === z[1];
      n += r.length - (closed ? 1 : 0);
    }
  }
  return n;
}

/**
 * Normalizes and validates a GeoJSON area: Polygon, MultiPolygon, or a Feature / FeatureCollection holding exactly
 * one of them. Rings: ≥ 4 positions, closed (an open ring is closed automatically), lng −180..180, lat −90..90,
 * no self-intersection (collinear back-tracking spikes included), holes inside the outer ring without crossing it,
 * holes not overlapping each other, MultiPolygon parts not overlapping, ≤ maxVertices in total. The vertex cap is
 * checked FIRST, so oversized input costs O(n) (security review M7); the intersection tests are grid-bucketed.
 * Returns issues (empty = valid).
 */
export function normalizeArea(
  input: unknown,
  maxVertices: number,
): { geometry: AreaGeometry | null; issues: GeoIssue[] } {
  const issues: GeoIssue[] = [];
  let g = input as { type?: string; coordinates?: unknown; geometry?: unknown; features?: unknown[] } | null;
  if (g && g.type === 'FeatureCollection') {
    const fs = Array.isArray(g.features) ? g.features : [];
    if (fs.length !== 1)
      return { geometry: null, issues: [{ code: 'ONE_FEATURE_EXPECTED', params: { features: fs.length } }] };
    g = fs[0] as typeof g;
  }
  if (g && g.type === 'Feature') g = g.geometry as typeof g;
  if (!g || (g.type !== 'Polygon' && g.type !== 'MultiPolygon') || !Array.isArray(g.coordinates))
    return { geometry: null, issues: [{ code: 'NOT_A_POLYGON', params: { type: g?.type ?? null } }] };
  const polys = (g.type === 'Polygon' ? [g.coordinates] : g.coordinates) as unknown[];
  const raw = rawVertexCount(polys);
  if (raw > maxVertices)
    return { geometry: null, issues: [{ code: 'TOO_MANY_VERTICES', params: { vertices: raw, max: maxVertices } }] };
  const out: PolygonCoords[] = [];
  polys.forEach((p, pi) => {
    if (!Array.isArray(p) || !p.length) {
      issues.push({ code: 'EMPTY_POLYGON', params: { polygon: pi } });
      return;
    }
    const rings: Ring[] = [];
    const ringNo: number[] = [];
    p.forEach((r, ri) => {
      if (!Array.isArray(r)) {
        issues.push({ code: 'INVALID_RING', params: { polygon: pi, ring: ri } });
        return;
      }
      const ring: Ring = [];
      for (const pos of r as unknown[]) {
        if (!Array.isArray(pos) || !isNum(pos[0]) || !isNum(pos[1])) {
          issues.push({ code: 'INVALID_POSITION', params: { polygon: pi, ring: ri } });
          return;
        }
        const [lng, lat] = [pos[0], pos[1]];
        if (lng < -180 || lng > 180 || lat < -90 || lat > 90) {
          issues.push({ code: 'OUT_OF_RANGE', params: { polygon: pi, ring: ri, position: [lng, lat] } });
          return;
        }
        const prev = ring[ring.length - 1];
        if (!prev || prev[0] !== lng || prev[1] !== lat) ring.push([lng, lat]);
      }
      const first = ring[0];
      const last = ring[ring.length - 1];
      if (first && last && (first[0] !== last[0] || first[1] !== last[1])) ring.push([first[0], first[1]]);
      if (ring.length < 4) {
        issues.push({ code: 'TOO_FEW_POINTS', params: { polygon: pi, ring: ri, min: 4 } });
        return;
      }
      rings.push(ring);
      ringNo.push(ri);
    });
    checkPolygon(rings, ringNo, pi, issues);
    out.push(rings);
  });
  // MultiPolygon parts must not overlap (touching is fine)
  if (out.length > 1) {
    const boxes = out.map((p) => ringBox(p[0] ?? []));
    for (let i = 0; i < out.length; i++)
      for (let j = i + 1; j < out.length; j++)
        if (out[i]![0] && out[j]![0] && boxesMeet(boxes[i]!, boxes[j]!) && polygonsOverlap(out[i]![0]!, out[j]![0]!))
          issues.push({ code: 'PARTS_OVERLAP', params: { polygon: i, other: j } });
  }
  if (issues.length) return { geometry: null, issues };
  const geometry: AreaGeometry =
    out.length === 1 ? { type: 'Polygon', coordinates: out[0]! } : { type: 'MultiPolygon', coordinates: out };
  const n = vertexCount(geometry);
  if (n > maxVertices)
    return { geometry: null, issues: [{ code: 'TOO_MANY_VERTICES', params: { vertices: n, max: maxVertices } }] };
  return { geometry, issues };
}

/** Self-intersections per ring, holes outside / crossing the outer ring, overlapping holes — one bucketed pass. */
function checkPolygon(rings: Ring[], ringNo: number[], pi: number, issues: GeoIssue[]): void {
  if (!rings.length) return;
  const selfAt = new Map<number, Position>();
  rings.forEach((r, k) => {
    const s = spikeAt(r);
    if (s) selfAt.set(k, s);
  });
  const segs = segmentsOf(rings);
  const holeOut = new Set<number>();
  const holesOverlap = new Set<string>();
  candidatePairs(segs, (s, t) => {
    if (s.g === t.g) {
      if (selfAt.has(s.g) || adjacent(s, t)) return;
      if (crosses(s, t)) selfAt.set(s.g, round(s.i > t.i ? [s.ax, s.ay] : [t.ax, t.ay]));
    } else if (properCross(s, t)) {
      const [a, b] = s.g < t.g ? [s.g, t.g] : [t.g, s.g];
      if (a === 0) holeOut.add(b);
      else holesOverlap.add(`${a}:${b}`);
    }
  });
  for (const [k, at] of [...selfAt.entries()].sort((x, y) => x[0] - y[0]))
    issues.push({ code: 'SELF_INTERSECTION', params: { polygon: pi, ring: ringNo[k], at } });
  const outer = rings[0]!;
  for (let k = 1; k < rings.length; k++)
    if (holeOut.has(k) || sideOf(rings[k]!, outer) === 'OUT')
      issues.push({ code: 'HOLE_OUTSIDE', params: { polygon: pi, ring: ringNo[k] } });
  // hole inside another hole (no crossing): bbox prefilter, then one representative vertex
  const boxes = rings.map(ringBox);
  for (let a = 1; a < rings.length; a++)
    for (let b = a + 1; b < rings.length; b++) {
      if (holesOverlap.has(`${a}:${b}`)) continue;
      if (!boxesMeet(boxes[a]!, boxes[b]!)) continue;
      if (sideOf(rings[a]!, rings[b]!) === 'IN' || sideOf(rings[b]!, rings[a]!) === 'IN') holesOverlap.add(`${a}:${b}`);
    }
  for (const key of [...holesOverlap].sort()) {
    const [a, b] = key.split(':').map(Number) as [number, number];
    issues.push({ code: 'HOLES_OVERLAP', params: { polygon: pi, ring: ringNo[a], other: ringNo[b] } });
  }
}

/** First proper crossing / collinear overlap of two non-adjacent edges of a closed ring, or a back-tracking spike. */
export function selfIntersection(ring: Ring): Position | null {
  const spike = spikeAt(ring);
  if (spike) return spike;
  let at: Position | null = null;
  candidatePairs(segmentsOf([ring]), (s, t) => {
    if (adjacent(s, t) || !crosses(s, t)) return false;
    at = round(s.i > t.i ? [s.ax, s.ay] : [t.ax, t.ay]);
    return true;
  });
  return at;
}

/**
 * True when two simple rings overlap (their interiors share area): an edge crosses properly, or a probe point of one
 * ring — a vertex, or an edge midpoint nudged into the ring's interior — lies strictly inside the other. Rings that only
 * touch along edges / at vertices do not overlap. Edge tests are bucketed; the probe tests are bounded to about
 * OVERLAP_BUDGET point-in-ring steps (larger rings are sampled — used for MultiPolygon parts and sibling warnings).
 */
export function polygonsOverlap(a: Ring, b: Ring): boolean {
  if (a.length < 4 || b.length < 4 || !boxesMeet(ringBox(a), ringBox(b))) return false;
  let hit = false;
  candidatePairs(segmentsOf([a, b]), (s, t) => {
    if (s.g !== t.g && properCross(s, t)) {
      hit = true;
      return true;
    }
    return false;
  });
  if (hit) return true;
  for (const [x, y] of probes(a, OVERLAP_BUDGET / b.length)) if (strictlyInside(y, x, b)) return true;
  for (const [x, y] of probes(b, OVERLAP_BUDGET / a.length)) if (strictlyInside(y, x, a)) return true;
  return false;
}
const OVERLAP_BUDGET = 8_000_000;

/** Vertices and inward-nudged edge midpoints of a ring, strided down to at most `max` points. */
function* probes(r: Ring, max: number): Generator<Position> {
  const n = r.length - 1;
  let area2 = 0;
  for (let i = 0; i < n; i++) area2 += r[i]![0] * r[i + 1]![1] - r[i + 1]![0] * r[i]![1];
  const sign = area2 >= 0 ? 1 : -1; // counter-clockwise: interior on the left
  const step = Math.max(1, Math.ceil((2 * n) / Math.max(1, max)));
  for (let i = 0; i < n; i += step) {
    const [ax, ay] = r[i]!;
    const [bx, by] = r[i + 1]!;
    yield [ax, ay];
    const dx = bx - ax;
    const dy = by - ay;
    const len = Math.hypot(dx, dy);
    if (!len) continue;
    const e = Math.min(len * 1e-3, 1e-6) / len;
    yield [(ax + bx) / 2 - dy * e * sign, (ay + by) / 2 + dx * e * sign];
  }
}

function strictlyInside(lat: number, lng: number, ring: Ring): boolean {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i]!;
    const [xj, yj] = ring[j]!;
    if (onSegment(lng, lat, xi, yi, xj, yj)) return false;
    if (yi > lat !== yj > lat && lng < ((xj - xi) * (lat - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

/** Any outer ring of `a` overlaps any outer ring of `b` (holes ignored — warnings only). */
export function geometriesOverlap(a: AreaGeometry, b: AreaGeometry): boolean {
  for (const p of polygonsOf(a))
    for (const q of polygonsOf(b)) if (p[0] && q[0] && polygonsOverlap(p[0], q[0])) return true;
  return false;
}

// ───────────────────────────── segment helpers ─────────────────────────────

type Seg = { ax: number; ay: number; bx: number; by: number; g: number; i: number; n: number };
type Box = { minX: number; minY: number; maxX: number; maxY: number };

const round = (p: Position): Position => [Number(p[0].toFixed(6)), Number(p[1].toFixed(6))];

function segmentsOf(rings: Ring[]): Seg[] {
  const out: Seg[] = [];
  rings.forEach((r, g) => {
    const n = r.length - 1;
    for (let i = 0; i < n; i++) out.push({ ax: r[i]![0], ay: r[i]![1], bx: r[i + 1]![0], by: r[i + 1]![1], g, i, n });
  });
  return out;
}

function ringBox(r: Ring): Box {
  const b = { minX: Infinity, minY: Infinity, maxX: -Infinity, maxY: -Infinity };
  for (const [x, y] of r) {
    if (x < b.minX) b.minX = x;
    if (x > b.maxX) b.maxX = x;
    if (y < b.minY) b.minY = y;
    if (y > b.maxY) b.maxY = y;
  }
  return b;
}
const boxesMeet = (a: Box, b: Box) => a.minX <= b.maxX && b.minX <= a.maxX && a.minY <= b.maxY && b.minY <= a.maxY;

/** Edges of the same ring that share a vertex (consecutive, or first and last). */
const adjacent = (s: Seg, t: Seg) => {
  const d = Math.abs(s.i - t.i);
  return d === 1 || d === s.n - 1;
};

/** A vertex where the ring turns back on itself along the same line (zero-width spike). */
function spikeAt(ring: Ring): Position | null {
  const n = ring.length - 1;
  if (n < 3) return null;
  for (let i = 0; i < n; i++) {
    const a = ring[i]!;
    const b = ring[(i + 1) % n]!;
    const c = ring[(i + 2) % n]!;
    if (orient(a, b, c) === 0 && (b[0] - a[0]) * (c[0] - b[0]) + (b[1] - a[1]) * (c[1] - b[1]) < 0) return round(b);
  }
  return null;
}

/** Where a ring lies relative to `other`: decided by the first of up to 8 vertices not on `other`'s boundary. */
function sideOf(ring: Ring, other: Ring): 'IN' | 'OUT' | 'EDGE' {
  const n = Math.min(ring.length - 1, 8);
  const step = Math.max(1, Math.floor((ring.length - 1) / n));
  for (let k = 0, i = 0; k < n; k++, i += step) {
    const [lng, lat] = ring[i]!;
    if (onRingEdge(lat, lng, other)) continue;
    return pointInRing(lat, lng, other) ? 'IN' : 'OUT';
  }
  return 'EDGE';
}

const P = (x: number, y: number): Position => [x, y];
const crosses = (s: Seg, t: Seg) => segmentsCross(P(s.ax, s.ay), P(s.bx, s.by), P(t.ax, t.ay), P(t.bx, t.by));
function properCross(s: Seg, t: Seg): boolean {
  const a = P(s.ax, s.ay);
  const b = P(s.bx, s.by);
  const c = P(t.ax, t.ay);
  const d = P(t.bx, t.by);
  return orient(a, b, c) * orient(a, b, d) < 0 && orient(c, d, a) * orient(c, d, b) < 0;
}

/**
 * Calls `visit` for every pair of segments whose bounding boxes meet (each pair once), bucketed on a √n × √n grid over
 * the segments' extent. Segments covering many cells go to a "long" list tested against everything (bbox prefilter).
 * `visit` returns true to stop. Worst case O(n²) cheap bbox tests (adversarial clustering), typical O(n).
 */
function candidatePairs(segs: Seg[], visit: (s: Seg, t: Seg) => boolean | void): void {
  const n = segs.length;
  if (n < 2) return;
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const s of segs) {
    minX = Math.min(minX, s.ax, s.bx);
    maxX = Math.max(maxX, s.ax, s.bx);
    minY = Math.min(minY, s.ay, s.by);
    maxY = Math.max(maxY, s.ay, s.by);
  }
  const k = Math.max(1, Math.min(1024, Math.ceil(Math.sqrt(n))));
  const w = (maxX - minX) / k || 1;
  const h = (maxY - minY) / k || 1;
  const cx = (x: number) => Math.min(k - 1, Math.max(0, Math.floor((x - minX) / w)));
  const cy = (y: number) => Math.min(k - 1, Math.max(0, Math.floor((y - minY) / h)));
  const cells: (number[] | undefined)[] = new Array<number[] | undefined>(k * k);
  const long: number[] = [];
  const isLong = new Uint8Array(n);
  const stamp = new Int32Array(n).fill(-1);
  const LONG_CELLS = 16;
  for (let s = 0; s < n; s++) {
    const a = segs[s]!;
    const ax0 = Math.min(a.ax, a.bx);
    const ax1 = Math.max(a.ax, a.bx);
    const ay0 = Math.min(a.ay, a.by);
    const ay1 = Math.max(a.ay, a.by);
    const test = (t: number): boolean => {
      if (stamp[t] === s) return false;
      stamp[t] = s;
      const b = segs[t]!;
      if (Math.max(b.ax, b.bx) < ax0 || Math.min(b.ax, b.bx) > ax1) return false;
      if (Math.max(b.ay, b.by) < ay0 || Math.min(b.ay, b.by) > ay1) return false;
      return visit(b, a) === true;
    };
    for (const t of long) if (test(t)) return;
    const x0 = cx(ax0);
    const x1 = cx(ax1);
    const y0 = cy(ay0);
    const y1 = cy(ay1);
    if ((x1 - x0 + 1) * (y1 - y0 + 1) > LONG_CELLS) {
      for (let t = 0; t < s; t++) if (!isLong[t] && test(t)) return;
      long.push(s);
      isLong[s] = 1;
      continue;
    }
    for (let x = x0; x <= x1; x++)
      for (let y = y0; y <= y1; y++) {
        const c = (cells[x * k + y] ??= []);
        for (const t of c) if (test(t)) return;
        c.push(s);
      }
  }
}

function orient(a: Position, b: Position, c: Position): number {
  const v = (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
  return Math.abs(v) < 1e-15 ? 0 : v > 0 ? 1 : -1;
}

function segmentsCross(a: Position, b: Position, c: Position, d: Position): boolean {
  const o1 = orient(a, b, c);
  const o2 = orient(a, b, d);
  const o3 = orient(c, d, a);
  const o4 = orient(c, d, b);
  if (o1 !== o2 && o3 !== o4) return true;
  // collinear overlaps
  const on = (p: Position, q: Position, r: Position) =>
    Math.min(p[0], r[0]) <= q[0] &&
    q[0] <= Math.max(p[0], r[0]) &&
    Math.min(p[1], r[1]) <= q[1] &&
    q[1] <= Math.max(p[1], r[1]);
  return (
    (o1 === 0 && on(a, c, b)) || (o2 === 0 && on(a, d, b)) || (o3 === 0 && on(c, a, d)) || (o4 === 0 && on(c, b, d))
  );
}

// ───────────────────────────── KML ─────────────────────────────

/**
 * One KML Placemark. `geometry` is a GeoJSON Polygon / MultiPolygon (unvalidated; normalizeArea validates), or null
 * when the placemark has no polygon (a Point / LineString) — callers report those as NOT_A_POLYGON instead of
 * dropping them silently (review L3).
 */
export type KmlPlacemark = { name: string | null; code: string | null; geometry: unknown };

export class KmlError extends Error {
  readonly code = 'KML_INVALID';
  constructor(message: string) {
    super(message);
    this.name = 'KmlError';
  }
}

/** Coordinate tuples "lng,lat[,alt]" separated by whitespace; spaces around the commas are tolerated. Linear. */
function coordsOf(text: string): number[][] {
  const tokens = text.trim().split(/\s+/).filter(Boolean);
  const tuples: string[] = [];
  let acc = '';
  for (const t of tokens) {
    if (acc && (acc.endsWith(',') || t.startsWith(','))) acc += t;
    else {
      if (acc) tuples.push(acc);
      acc = t;
    }
  }
  if (acc) tuples.push(acc);
  return tuples.map((t) => t.split(',').slice(0, 2).map(Number));
}

/**
 * KML reader (no dependency): a single linear pass of the shared XML tokenizer (security review H3 — the regex reader
 * was quadratic on unclosed tags). Refuses DOCTYPE / ENTITY declarations and unbalanced or mismatched tags
 * (KmlError KML_INVALID). Every Placemark is returned: polygons (Polygon / MultiGeometry) → GeoJSON Polygon /
 * MultiPolygon, otherwise `geometry: null`. `name` is the Placemark's own <name> child; `code` = ExtendedData
 * Data / SimpleData named "code" (case-insensitive) when present.
 */
export function parseKml(xml: string): KmlPlacemark[] {
  const out: KmlPlacemark[] = [];
  type Pm = { name: string | null; code: string | null; polys: number[][][][]; depth: number };
  let pm: Pm | null = null;
  let nameBuf: string[] | null = null;
  let codeTag: string | null = null;
  let codeBuf: string[] = [];
  let valueBuf: string[] | null = null;
  let inValue = false;
  let poly: { outer: number[][] | null; inners: number[][][] } | null = null;
  let boundary: 'outer' | 'inner' | null = null;
  let coordBuf: string[] | null = null;
  try {
    scanXml(xml, {
      open(name, attrs, self, depth) {
        if (name === 'Placemark') {
          if (pm) throw new KmlError('Nested Placemark');
          pm = { name: null, code: null, polys: [], depth };
          if (self) {
            out.push({ name: null, code: null, geometry: null });
            pm = null;
          }
          return;
        }
        if (!pm || self) return;
        const p: Pm = pm;
        if (name === 'name' && depth === p.depth + 1) nameBuf = [];
        else if ((name === 'Data' || name === 'SimpleData') && !codeTag && p.code === null) {
          if ((attrOf(attrs, 'name') ?? '').toLowerCase() === 'code') {
            codeTag = name;
            codeBuf = [];
            valueBuf = null;
          }
        } else if (name === 'value' && codeTag === 'Data') {
          inValue = true;
          valueBuf = [];
        } else if (name === 'Polygon') {
          if (poly) throw new KmlError('Nested Polygon');
          poly = { outer: null, inners: [] };
        } else if (poly && name === 'outerBoundaryIs') boundary = 'outer';
        else if (poly && name === 'innerBoundaryIs') boundary = 'inner';
        else if (poly && boundary && name === 'coordinates') coordBuf = [];
      },
      text(raw, cdata) {
        const t = cdata ? raw : xmlDecode(raw);
        if (coordBuf) coordBuf.push(t);
        if (nameBuf) nameBuf.push(t);
        if (codeTag) codeBuf.push(t);
        if (inValue && valueBuf) valueBuf.push(t);
      },
      close(name, depth) {
        if (!pm) return;
        const p: Pm = pm;
        if (name === 'coordinates' && coordBuf && poly) {
          const ring = coordsOf(coordBuf.join(''));
          if (boundary === 'outer') poly.outer ??= ring;
          else if (boundary === 'inner') poly.inners.push(ring);
          coordBuf = null;
        } else if (name === 'outerBoundaryIs' || name === 'innerBoundaryIs') boundary = null;
        else if (name === 'Polygon' && poly) {
          p.polys.push([poly.outer ?? [], ...poly.inners]);
          poly = null;
        } else if (name === 'value') inValue = false;
        else if (name === codeTag) {
          const v = valueBuf?.join('').trim();
          p.code = (v !== undefined ? v : codeBuf.join('').trim()) || null;
          codeTag = null;
        } else if (name === 'name' && nameBuf && depth === p.depth + 1) {
          p.name = nameBuf.join('').trim();
          nameBuf = null;
        } else if (name === 'Placemark') {
          out.push({
            name: p.name,
            code: p.code,
            geometry: !p.polys.length
              ? null
              : p.polys.length === 1
                ? { type: 'Polygon', coordinates: p.polys[0] }
                : { type: 'MultiPolygon', coordinates: p.polys },
          });
          pm = null;
        }
      },
    });
  } catch (e) {
    if (e instanceof XmlScanError) throw new KmlError(e.message);
    throw e;
  }
  return out;
}
