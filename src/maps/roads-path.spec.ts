import { GoogleRoadsAdapter, RoadsError } from './roads-adapter.js';
import { believable, chunksOf, pieces, shareable, stitch, type TP } from './roads-path.js';

const V = 'v2';
const at = (min: number) => new Date(min * 60_000);
const pt = (min: number, step = min): TP => ({ t: min * 60_000, lat: 20 + step * 0.0005, lng: 73 });
const line = (n: number) => Array.from({ length: n }, (_, i) => pt(i));
const same = (c: TP[]) => c.map(({ lat, lng }, originalIndex) => ({ lat, lng, originalIndex }));

describe('which points may go to Google', () => {
  const day = line(10);
  const mins = (rows: Parameters<typeof shareable>[1]) => shareable(day, rows, V).map((p) => p.t / 60_000);
  it('none without an answer, after a no, or for an older text', () => {
    expect(mins([])).toEqual([]);
    expect(mins([{ textVersion: V, accepted: false, at: at(0) }])).toEqual([]);
    expect(mins([{ textVersion: 'v1', accepted: true, at: at(0) }])).toEqual([]);
  });
  it('only points recorded from the agreement on', () => {
    expect(mins([{ textVersion: V, accepted: true, at: at(6) }])).toEqual([6, 7, 8, 9]);
  });
  it('nothing at all after a withdrawal, and never the time between a no and a new yes', () => {
    const yes = { textVersion: V, accepted: true, at: at(2) };
    const no = { textVersion: V, accepted: false, at: at(5) };
    expect(mins([yes, no])).toEqual([]);
    expect(mins([yes, no, { ...yes, at: at(8) }])).toEqual([2, 3, 4, 8, 9]);
    // a no given offline at 3 and received after a yes of 5: nothing from 3 on until the next yes
    const late = { textVersion: V, accepted: false, at: at(3) };
    expect(mins([yes, { ...yes, at: at(5) }, late])).toEqual([]);
    expect(mins([yes, late, { ...yes, at: at(9) }])).toEqual([2, 9]);
  });
});

describe('pieces and requests', () => {
  it('a point that may not go out is only in recorded pieces', () => {
    const all = line(10);
    const allowed = new Set(all.slice(6));
    const p = pieces(all, allowed);
    expect(p.map((x) => x.share)).toEqual([false, true]);
    expect(
      p
        .filter((x) => x.share)
        .flatMap((x) => x.points)
        .every((x) => allowed.has(x)),
    ).toBe(true);
    expect(p[0]!.points.at(-1)).toEqual(p[1]!.points[0]); // the drawn line has no hole
    const back = pieces(all, new Set(all.slice(0, 4)));
    expect(back.map((x) => x.share)).toEqual([true, false]);
    expect(back[0]!.points).toHaveLength(4);
  });
  it('splits at gaps and sends nothing for standing still', () => {
    const far = [pt(0), pt(1), pt(100, 2), pt(101, 3)];
    expect(pieces(far, new Set(far))).toHaveLength(2);
    const still = [pt(0, 1), pt(1, 1), pt(2, 1)];
    expect(pieces(still, new Set(still))).toEqual([]);
  });
  it.each([2, 99, 100, 101, 195, 196, 400])(
    '%i points: at most 100 a request, joined without loss or repetition',
    (n) => {
      const pts = line(n);
      const chunks = chunksOf(pts);
      expect(chunks.every((c) => c.length <= 100 && c.length > 1)).toBe(true);
      const out = stitch(chunks, chunks.map(same));
      expect(out).toHaveLength(1);
      const lats = out[0]!.points.map((p) => p.lat);
      expect(new Set(lats).size).toBe(n);
      expect(lats).toEqual([...lats].sort((a, b) => a - b));
    },
  );
  it.each([5, 100, 101, 250])('%i points: a line nobody agreed to looks like one Google could not place', (n) => {
    const pts = line(n).flatMap((p) => [p, { ...p, t: p.t + 1_000 }]); // stands still at every point
    const [no] = pieces(pts, new Set());
    const [yes] = pieces(pts, new Set(pts));
    const chunks = chunksOf(yes!.points);
    const got = stitch(
      chunks,
      chunks.map(() => []),
    );
    expect(got).toEqual([{ kind: 'RECORDED', points: no!.points.map(({ lat, lng }) => ({ lat, lng })) }]);
  });
  it('keeps the recorded line where the answer is not believable', () => {
    const sent = line(5);
    expect(believable(sent, [])).toBe(false);
    expect(
      believable(
        sent,
        same(sent).map((p) => ({ ...p, lng: p.lng + 0.01 })),
      ),
    ).toBe(false);
    expect(stitch([sent], [[]])).toEqual([{ kind: 'RECORDED', points: sent.map(({ lat, lng }) => ({ lat, lng })) }]);
  });
});

describe('Google Roads adapter (no real request)', () => {
  const answer = (status: number, body: unknown = {}) => new Response(JSON.stringify(body), { status });
  it('sends coordinates and the key, nothing else', async () => {
    const http = vi.fn<typeof fetch>().mockResolvedValue(
      answer(200, {
        snappedPoints: [{ location: { latitude: 1, longitude: 2 }, originalIndex: 0, placeId: 'x' }, { location: {} }],
      }),
    );
    const got = await new GoogleRoadsAdapter(http).snap([pt(1), pt(2)], 'KEY');
    expect(got).toEqual([{ lat: 1, lng: 2, originalIndex: 0 }]);
    const url = new URL(http.mock.calls[0]![0] as string);
    expect(url.host).toBe('roads.googleapis.com');
    expect([...url.searchParams.keys()].sort()).toEqual(['interpolate', 'key', 'path']);
    expect(url.searchParams.get('path')).toBe('20.000500,73.000000|20.001000,73.000000');
  });
  it.each([
    [403, 'KEY_REFUSED'],
    [400, 'BAD_POINTS'],
    [404, 'UNAVAILABLE'],
    [429, 'QUOTA'],
    [500, 'UNAVAILABLE'],
  ])('HTTP %i is %s and the error holds neither key nor place', async (status, code) => {
    const e = await new GoogleRoadsAdapter(vi.fn<typeof fetch>().mockResolvedValue(answer(status)))
      .snap([pt(1)], 'SECRETKEY')
      .catch((x: unknown) => x);
    expect(e).toBeInstanceOf(RoadsError);
    expect((e as RoadsError).code).toBe(code);
    expect(JSON.stringify(e) + String(e) + ((e as Error).stack ?? '')).not.toMatch(/SECRETKEY|73\.0/);
  });
  it('a 400 about the key is told from a 400 about the points', async () => {
    const reply = (message: string) =>
      vi
        .fn<typeof fetch>()
        .mockImplementation(() =>
          Promise.resolve(
            new Response(JSON.stringify({ error: { code: 400, message, status: 'INVALID_ARGUMENT' } }), {
              status: 400,
            }),
          ),
        );
    const code = async (m: string) =>
      ((await new GoogleRoadsAdapter(reply(m)).snap([pt(1)], 'K').catch((x: unknown) => x)) as RoadsError).code;
    expect(await code('The key you provided is invalid.')).toBe('KEY_REFUSED');
    expect(await code('path parameter contains an invalid value.')).toBe('BAD_POINTS');
  });
  it('a network failure whose message holds the address is not passed on', async () => {
    const http = vi.fn<typeof fetch>().mockRejectedValue(new Error('failed https://x?key=SECRETKEY'));
    const e = await new GoogleRoadsAdapter(http).snap([pt(1)], 'SECRETKEY').catch((x: unknown) => x);
    expect(String(e) + String((e as Error).cause)).not.toContain('SECRETKEY');
  });
});
