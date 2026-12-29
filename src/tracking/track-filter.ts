import { distanceM } from '../geo/geo.js';

/** One stored location sample as the distance filter sees it (t = epoch ms). */
export type TrackPoint = {
  t: number;
  lat: number;
  lng: number;
  acc: number | null;
  mock: boolean;
  lowAccuracy: boolean;
};
export type TrackFilterPolicy = { maxSpeedKmh: number; stopRadiusM: number; stopMinMinutes: number };
export type TrackStop = { from: number; to: number; lat: number; lng: number; durationMin: number };
export type TrackResult = {
  /** points used for the distance (mock / inaccurate / impossible jumps removed) */
  kept: TrackPoint[];
  /** the other points, each under one reason (the first that applies): input = kept + mock + lowAccuracy + jump */
  dropped: { lowAccuracy: number; mock: number; jump: number };
  distanceKm: number;
  stops: TrackStop[];
  movingMinutes: number;
  idleMinutes: number;
};

export const DEFAULT_TRACK_FILTER: TrackFilterPolicy = { maxSpeedKmh: 150, stopRadiusM: 100, stopMinMinutes: 5 };
const r3 = (n: number) => Math.round(n * 1000) / 1000;
/** consecutive mutually consistent rejected points that re-anchor the track (review M10) */
const REANCHOR_AFTER = 3;

/**
 * PHASE9_CONTRACT §5.3 distance filter — the one function used by tracking summaries, the timeline and expenses:
 * drop low-accuracy and mock points, drop points implying a speed above `maxSpeedKmh` from the last kept point, ignore
 * moves shorter than max(accuracy, 10 m), sum haversine; stops = consecutive kept points within `stopRadiusM` of the
 * cluster's first point lasting ≥ `stopMinMinutes`.
 */
export function filterTrack(
  input: readonly TrackPoint[],
  policy: TrackFilterPolicy = DEFAULT_TRACK_FILTER,
): TrackResult {
  const real = input.filter((p) => !p.mock);
  const exact = real.filter((p) => !p.lowAccuracy);
  let pts = [...exact].sort((a, b) => a.t - b.t);
  const jump = (a: TrackPoint, b: TrackPoint) => {
    const d = distanceM(a.lat, a.lng, b.lat, b.lng);
    const hours = (b.t - a.t) / 3_600_000;
    return hours <= 0 ? d > 50 : d / 1000 / hours > policy.maxSpeedKmh;
  };
  // review M10: a bad kept fix (typically the first of the day) would reject every real point after it. When at least
  // REANCHOR_AFTER consecutive rejected points agree with each other and outnumber the kept ones, the last kept point
  // is the outlier: it is removed and the pass runs again.
  let kept: TrackPoint[] = [];
  let meters = 0;
  for (let pass = 0; pass <= pts.length; pass++) {
    kept = [];
    meters = 0;
    let anchor: TrackPoint | null = null; // last point the distance was measured from
    let run: TrackPoint[] = [];
    let outlier: TrackPoint | null = null;
    for (const p of pts) {
      const last = kept[kept.length - 1];
      if (last && jump(last, p)) {
        if (run.length && jump(run[run.length - 1]!, p)) run = [];
        run.push(p);
        if (run.length >= REANCHOR_AFTER && run.length > kept.length) {
          outlier = last;
          break;
        }
        continue;
      }
      run = [];
      kept.push(p);
      if (!anchor) {
        anchor = p;
        continue;
      }
      const d = distanceM(anchor.lat, anchor.lng, p.lat, p.lng);
      if (d >= Math.max(p.acc ?? 0, anchor.acc ?? 0, 10)) {
        meters += d;
        anchor = p;
      }
    }
    if (!outlier) break;
    pts = pts.filter((x) => x !== outlier);
  }
  const stops: TrackStop[] = [];
  let i = 0;
  while (i < kept.length) {
    const first = kept[i]!;
    let j = i;
    while (
      j + 1 < kept.length &&
      distanceM(first.lat, first.lng, kept[j + 1]!.lat, kept[j + 1]!.lng) <= policy.stopRadiusM
    )
      j++;
    const dur = (kept[j]!.t - first.t) / 60_000;
    if (j > i && dur >= policy.stopMinMinutes) {
      const group = kept.slice(i, j + 1);
      stops.push({
        from: first.t,
        to: kept[j]!.t,
        lat: group.reduce((a, p) => a + p.lat, 0) / group.length,
        lng: group.reduce((a, p) => a + p.lng, 0) / group.length,
        durationMin: Math.round(dur),
      });
      i = j + 1;
    } else i++;
  }
  const span = kept.length > 1 ? (kept[kept.length - 1]!.t - kept[0]!.t) / 60_000 : 0;
  const idle = stops.reduce((a, s) => a + s.durationMin, 0);
  return {
    kept,
    dropped: {
      mock: input.length - real.length,
      lowAccuracy: real.length - exact.length,
      // also the outlier a track re-anchored from
      jump: exact.length - kept.length,
    },
    distanceKm: r3(meters / 1000),
    stops,
    movingMinutes: Math.max(0, Math.round(span - idle)),
    idleMinutes: idle,
  };
}

/** Evenly thins a point list to at most `max` points, always keeping the first and the last. */
export function downsample<T>(points: readonly T[], max: number): T[] {
  if (points.length <= max) return [...points];
  const out: T[] = [];
  const step = (points.length - 1) / (max - 1);
  for (let k = 0; k < max; k++) out.push(points[Math.round(k * step)]!);
  return out;
}
