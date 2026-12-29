import type { AppConfig } from '../config/config.schema.js';
import type { P, Snapped } from './roads-path.js';

export type RoadsErrorCode = 'REFUSED' | 'QUOTA' | 'UNAVAILABLE';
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
      body = status === 200 ? await res.json() : null;
    } catch {
      throw new RoadsError('UNAVAILABLE');
    }
    if (status === 429) throw new RoadsError('QUOTA');
    if (status >= 400 && status < 500) throw new RoadsError('REFUSED');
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
