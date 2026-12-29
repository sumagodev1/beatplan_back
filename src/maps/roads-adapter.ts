import type { AppConfig } from '../config/config.schema.js';
import type { P, Snapped } from './roads-path.js';

/**
 * Google's documented answers (https://developers.google.com/maps/documentation/roads/errors, read 2026-12-29):
 * KEY_REFUSED  400 about the key (wrong, missing, API not enabled for it) and 403 (key, billing, own usage cap)
 * QUOTA        429: the project's request limit is reached
 * BAD_POINTS   any other 400: this request can never succeed
 * UNAVAILABLE  network, 5xx, and everything that is not documented
 */
export type RoadsErrorCode = 'KEY_REFUSED' | 'QUOTA' | 'BAD_POINTS' | 'UNAVAILABLE';
/** Never carries the request: its address holds the key and the coordinates. */
export class RoadsError extends Error {
  constructor(readonly code: RoadsErrorCode) {
    super(`roads: ${code}`);
  }
}

export abstract class RoadsAdapter {
  abstract readonly simulated: boolean;
  /** At most 100 coordinates; nothing else about the person, the day or the time goes out. */
  abstract snap(points: readonly P[], key: string): Promise<Snapped[]>;
}

/** Development and tests: moves nothing, contacts nobody. */
export class MockRoadsAdapter extends RoadsAdapter {
  readonly simulated = true;
  snap(points: readonly P[]): Promise<Snapped[]> {
    return Promise.resolve(points.map(({ lat, lng }, originalIndex) => ({ lat, lng, originalIndex })));
  }
}

const aboutKey = (body: unknown): boolean =>
  /\b(api )?key\b|API_KEY_INVALID/i.test(JSON.stringify((body as { error?: unknown } | null)?.error ?? ''));
const num = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

export class GoogleRoadsAdapter extends RoadsAdapter {
  readonly simulated = false;
  constructor(private readonly http: typeof fetch = fetch) {
    super();
  }
  async snap(points: readonly P[], key: string): Promise<Snapped[]> {
    const q = new URLSearchParams({
      interpolate: 'true',
      path: points.map((p) => `${p.lat.toFixed(6)},${p.lng.toFixed(6)}`).join('|'),
      key,
    });
    let status: number;
    let body: unknown;
    try {
      const res = await this.http(`https://roads.googleapis.com/v1/snapToRoads?${q}`, {
        signal: AbortSignal.timeout(10_000),
        redirect: 'error',
      });
      status = res.status;
      body = status === 200 || status === 400 ? await res.json() : null;
    } catch {
      throw new RoadsError('UNAVAILABLE');
    }
    if (status === 403) throw new RoadsError('KEY_REFUSED');
    if (status === 429) throw new RoadsError('QUOTA');
    // both kinds of 400 are INVALID_ARGUMENT: only the text tells the key from the points (read here, never kept)
    if (status === 400) throw new RoadsError(aboutKey(body) ? 'KEY_REFUSED' : 'BAD_POINTS');
    if (status !== 200) throw new RoadsError('UNAVAILABLE');
    const list = (body as { snappedPoints?: unknown } | null)?.snappedPoints;
    if (!Array.isArray(list)) return []; // no road near the points
    return list.flatMap((x: { location?: { latitude?: unknown; longitude?: unknown }; originalIndex?: unknown }) =>
      num(x?.location?.latitude) && num(x.location.longitude)
        ? [
            {
              lat: x.location.latitude,
              lng: x.location.longitude,
              ...(num(x.originalIndex) ? { originalIndex: x.originalIndex } : {}),
            },
          ]
        : [],
    );
  }
}

export const roadsAdapterOf = (c: AppConfig): RoadsAdapter =>
  c.ROADS_PROVIDER === 'google' ? new GoogleRoadsAdapter() : new MockRoadsAdapter();
