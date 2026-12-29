import { createHash } from 'node:crypto';
import { distanceM } from '../geo/geo.js';

/** Pure rules of the Google Roads line: which points may go out, in which pieces, and which answers are believed. */
export type P = { lat: number; lng: number };
/** `rx` = when the server received the point (default: long enough ago to be judged by `t` alone) */
export type TP = P & { t: number; rx?: number };
export type Snapped = P & { originalIndex?: number | undefined };
export type RoadSegment = { kind: 'ROAD' | 'RECORDED'; points: P[] };

/** Google: at most 100 points per request. */
export const MAX_POINTS = 100;
const OVERLAP = 5;
const MIN_STEP_M = 10;
const GAP_MS = 30 * 60_000;
const GAP_M = 2_000;
const MAX_SHIFT_M = 100;

export type ConsentRow = { textVersion: string; accepted: boolean; at: Date };

/** The answer that counts now: the last one, and only when it was for the current text. */
export function currentAnswer(rows: readonly ConsentRow[], version: string): ConsentRow | null {
  const last = rows.at(-1);
  return last && last.textVersion === version ? last : null;
}

/**
 * Points recorded while the person had agreed to the current text; none when the last answer is no. `rows` in the order
 * of receipt (a point the server already had before the yes stays here, whatever the phone's clock said): a yes opens a time that a later received no closes from ITS moment on, also when that lies further back.
 */
export function shareable<T extends { t: number; rx?: number }>(
  points: readonly T[],
  rows: readonly ConsentRow[],
  version: string,
): T[] {
  if (!currentAnswer(rows, version)?.accepted) return [];
  let open: { from: number; to: number }[] = [];
  for (const r of rows) {
    const at = r.at.getTime();
    if (r.accepted && r.textVersion === version) open.push({ from: at, to: Infinity });
    else if (!r.accepted) open = open.map((w) => ({ from: w.from, to: Math.min(w.to, at) }));
  }
  return points.filter((p) => open.some((w) => p.t >= w.from && p.t < w.to && (p.rx ?? p.t) >= w.from));
}

const hop = (a: P, b: P) => distanceM(a.lat, a.lng, b.lat, b.lng);

/**
 * Splits the day into connected pieces. A piece is `share` when every point of it may go out; the others stay recorded
 * lines. Neighbouring pieces share their border point only when that point may not go out anyway.
 */
export function pieces(all: readonly TP[], allowed: ReadonlySet<TP>): { share: boolean; points: TP[] }[] {
  const out: { share: boolean; points: TP[] }[] = [];
  let prev: TP | null = null;
  for (const p of all) {
    const share = allowed.has(p);
    const last = out.at(-1);
    const broken = !prev || p.t - prev.t > GAP_MS || hop(prev, p) > GAP_M;
    if (!last || broken) out.push({ share, points: [p] });
    else if (last.share === share) {
      // standing still adds nothing; the same rule for both kinds, or the line would tell who did not agree
      if (hop(last.points.at(-1)!, p) >= MIN_STEP_M) last.points.push(p);
    } else if (share) {
      last.points.push(p); // the recorded line reaches the first shared point
      out.push({ share, points: [p] });
    } else out.push({ share, points: [last.points.at(-1)!, p] });
    prev = p;
  }
  return out.filter((x) => x.points.length > 1);
}

/** Requests of one piece: ≤ 100 points, 5 points overlap. */
export function chunksOf<T>(points: readonly T[]): T[][] {
  const out: T[][] = [];
  for (let i = 0; ; i += MAX_POINTS - OVERLAP) {
    out.push(points.slice(i, i + MAX_POINTS));
    if (i + MAX_POINTS >= points.length) return out;
  }
}

const length = (p: readonly P[]) => p.slice(1).reduce((a, x, i) => a + hop(p[i]!, x), 0);

/** Google may put sparse points on a wrong road: then the recorded line is the honest one. */
export function believable(sent: readonly P[], got: readonly Snapped[]): boolean {
  const own = got.filter((g) => g.originalIndex !== undefined && sent[g.originalIndex]);
  if (own.length < Math.max(2, sent.length / 2)) return false;
  if (own.some((g) => hop(sent[g.originalIndex!]!, g) > MAX_SHIFT_M)) return false;
  return length(got) <= 3 * length(sent) + 500;
}

const pure = ({ lat, lng }: P): P => ({ lat, lng });

/** Joins the answers of a piece; the overlap is cut at the same recorded point on both sides. */
export function stitch(chunks: readonly (readonly P[])[], answers: readonly (readonly Snapped[])[]): RoadSegment[] {
  const out: RoadSegment[] = [];
  chunks.forEach((sent, k) => {
    const got = answers[k]!;
    const ok = believable(sent, got);
    const first = k === 0 ? 0 : 2;
    const last = k === chunks.length - 1 ? sent.length - 1 : MAX_POINTS - OVERLAP + 2;
    let points: P[];
    if (ok) {
      const from = k === 0 ? 0 : got.findIndex((g) => (g.originalIndex ?? -1) >= first);
      const to =
        k === chunks.length - 1
          ? got.length - 1
          : got.findLastIndex((g) => g.originalIndex !== undefined && g.originalIndex <= last);
      points = got.slice(Math.max(0, from), to + 1).map(pure);
    } else points = sent.slice(first, last + 1).map(pure);
    const prev = out.at(-1);
    const kind = ok ? 'ROAD' : 'RECORDED';
    // recorded parts repeat the point they were cut at
    if (prev?.kind === kind) prev.points.push(...(ok ? points : points.slice(1)));
    else {
      if (prev && points[0]) prev.points.push(points[0]);
      out.push({ kind, points });
    }
  });
  return out;
}

export const inputHash = (all: readonly TP[], allowed: ReadonlySet<TP>) =>
  createHash('sha256')
    .update(all.map((p) => `${p.t},${p.lat},${p.lng},${allowed.has(p) ? 1 : 0}`).join(';'))
    .digest('hex');
