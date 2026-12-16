/**
 * Shared geo module (PHASE7_CONTRACT §3): pure TypeScript (the embedded PostgreSQL has no PostGIS — decision
 * 2026-12-16). GeoJSON order is [lng, lat]. Distances on a sphere (R = 6 371 000 m, as the mobile app); polygon tests are planar in
 * lat/lng, which is exact enough for territory / geofence sizes (no antimeridian crossing in India).
 */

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

/**
 * Normalizes and validates a GeoJSON area: Polygon, MultiPolygon, or a Feature / FeatureCollection holding exactly
 * one of them. Rings: ≥ 4 positions, closed (an open ring is closed automatically), lng −180..180, lat −90..90,
 * no self-intersection, holes inside the outer ring, ≤ maxVertices in total. Returns issues (empty = valid).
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
  const out: PolygonCoords[] = [];
  polys.forEach((p, pi) => {
    if (!Array.isArray(p) || !p.length) {
      issues.push({ code: 'EMPTY_POLYGON', params: { polygon: pi } });
      return;
    }
    const rings: Ring[] = [];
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
      const x = selfIntersection(ring);
      if (x) issues.push({ code: 'SELF_INTERSECTION', params: { polygon: pi, ring: ri, at: x } });
      rings.push(ring);
    });
    if (rings.length > 1)
      for (const [hi, hole] of rings.slice(1).entries())
        if (!hole.every(([lng, lat]) => pointInRing(lat, lng, rings[0]!)))
          issues.push({ code: 'HOLE_OUTSIDE', params: { polygon: pi, ring: hi + 1 } });
    out.push(rings);
  });
  if (issues.length) return { geometry: null, issues };
  const geometry: AreaGeometry =
    out.length === 1 ? { type: 'Polygon', coordinates: out[0]! } : { type: 'MultiPolygon', coordinates: out };
  const n = vertexCount(geometry);
  if (n > maxVertices)
    return { geometry: null, issues: [{ code: 'TOO_MANY_VERTICES', params: { vertices: n, max: maxVertices } }] };
  return { geometry, issues };
}

/** First proper crossing of two non-adjacent edges of a closed ring (null = simple ring). O(n²); n ≤ maxVertices. */
export function selfIntersection(ring: Ring): Position | null {
  const n = ring.length - 1;
  for (let i = 0; i < n; i++) {
    const a = ring[i]!;
    const b = ring[i + 1]!;
    const minX = Math.min(a[0], b[0]);
    const maxX = Math.max(a[0], b[0]);
    const minY = Math.min(a[1], b[1]);
    const maxY = Math.max(a[1], b[1]);
    for (let j = i + 2; j < n; j++) {
      if (i === 0 && j === n - 1) continue; // first and last edge share the closing vertex
      const c = ring[j]!;
      const d = ring[j + 1]!;
      if (
        Math.max(c[0], d[0]) < minX ||
        Math.min(c[0], d[0]) > maxX ||
        Math.max(c[1], d[1]) < minY ||
        Math.min(c[1], d[1]) > maxY
      )
        continue;
      if (segmentsCross(a, b, c, d)) return [Number(c[0].toFixed(6)), Number(c[1].toFixed(6))];
    }
  }
  return null;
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

export type KmlPlacemark = { name: string | null; code: string | null; geometry: unknown };

/**
 * Minimal KML reader (no dependency, decision 2026-12-16): every Placemark with Polygon / MultiGeometry polygons →
 * a GeoJSON Polygon / MultiPolygon (unvalidated; normalizeArea validates). `code` = ExtendedData Data/SimpleData named
 * "code" (case-insensitive) when present. Points / lines are ignored.
 */
export function parseKml(xml: string): KmlPlacemark[] {
  const out: KmlPlacemark[] = [];
  const placemarks = matchAll(xml, /<(?:\w+:)?Placemark\b[^>]*>([\s\S]*?)<\/(?:\w+:)?Placemark>/g);
  for (const pm of placemarks) {
    const name = textOf(pm, 'name');
    const codeMatch =
      /<(?:\w+:)?(?:Data|SimpleData)\b[^>]*name\s*=\s*["']code["'][^>]*>([\s\S]*?)<\/(?:\w+:)?(?:Data|SimpleData)>/i.exec(
        pm,
      );
    const code = codeMatch ? (textOf(codeMatch[1]!, 'value') ?? decode(codeMatch[1]!.trim())) : null;
    const polys = matchAll(pm, /<(?:\w+:)?Polygon\b[^>]*>([\s\S]*?)<\/(?:\w+:)?Polygon>/g).map((p) => {
      const outer = /<(?:\w+:)?outerBoundaryIs\b[^>]*>([\s\S]*?)<\/(?:\w+:)?outerBoundaryIs>/.exec(p)?.[1] ?? '';
      const inners = matchAll(p, /<(?:\w+:)?innerBoundaryIs\b[^>]*>([\s\S]*?)<\/(?:\w+:)?innerBoundaryIs>/g);
      return [coordsOf(outer), ...inners.map(coordsOf)];
    });
    if (!polys.length) continue;
    out.push({
      name,
      code: code || null,
      geometry:
        polys.length === 1 ? { type: 'Polygon', coordinates: polys[0] } : { type: 'MultiPolygon', coordinates: polys },
    });
  }
  return out;
}

function matchAll(s: string, re: RegExp): string[] {
  const out: string[] = [];
  let m: RegExpExecArray | null;
  while ((m = re.exec(s))) out.push(m[1]!);
  return out;
}

function textOf(s: string, tag: string): string | null {
  const m = new RegExp(`<(?:\\w+:)?${tag}\\b[^>]*>([\\s\\S]*?)</(?:\\w+:)?${tag}>`).exec(s);
  return m ? decode(m[1]!.trim()) : null;
}

function decode(s: string): string {
  return s
    .replace(/^<!\[CDATA\[([\s\S]*)\]\]>$/, '$1')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

function coordsOf(block: string): number[][] {
  const text = /<(?:\w+:)?coordinates\b[^>]*>([\s\S]*?)<\/(?:\w+:)?coordinates>/.exec(block)?.[1] ?? '';
  return text
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .map((t) => t.split(',').slice(0, 2).map(Number));
}
