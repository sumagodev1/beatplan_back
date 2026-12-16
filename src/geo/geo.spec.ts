import {
  areaKm2,
  bboxOf,
  circleBBox,
  distanceM,
  normalizeArea,
  parseKml,
  pointInGeometry,
  selfIntersection,
  type AreaGeometry,
} from './geo.js';

// A ~1.1 km square around Nashik CBS ([lng, lat])
const square = [
  [73.78, 20.0],
  [73.79, 20.0],
  [73.79, 20.01],
  [73.78, 20.01],
  [73.78, 20.0],
];

describe('geo — distance and boxes', () => {
  it('haversine distance: 0.001° of latitude ≈ 111 m; Nashik → Pune ≈ 165 km', () => {
    expect(distanceM(20, 73.78, 20.001, 73.78)).toBeCloseTo(111.2, 0);
    const d = distanceM(19.9975, 73.7898, 18.5204, 73.8567);
    expect(d).toBeGreaterThan(160_000);
    expect(d).toBeLessThan(170_000);
  });

  it('circle bbox contains the circle (200 m)', () => {
    const b = circleBBox(20, 73.78, 200);
    expect(distanceM(20, 73.78, b.maxLat, 73.78)).toBeCloseTo(200, 0);
    expect(distanceM(20, 73.78, 20, b.maxLng)).toBeCloseTo(200, 0);
  });
});

describe('geo — polygons', () => {
  const g = normalizeArea({ type: 'Polygon', coordinates: [square] }, 100).geometry!;

  it('point in polygon: inside, outside, on the edge, in a hole', () => {
    expect(pointInGeometry(20.005, 73.785, g)).toBe(true);
    expect(pointInGeometry(20.02, 73.785, g)).toBe(false);
    expect(pointInGeometry(20.0, 73.785, g)).toBe(true); // edge
    const holed: AreaGeometry = {
      type: 'Polygon',
      coordinates: [
        square as [number, number][],
        [
          [73.783, 20.003],
          [73.787, 20.003],
          [73.787, 20.007],
          [73.783, 20.007],
          [73.783, 20.003],
        ],
      ],
    };
    expect(pointInGeometry(20.005, 73.785, holed)).toBe(false);
    expect(pointInGeometry(20.001, 73.781, holed)).toBe(true);
  });

  it('area and bbox', () => {
    expect(areaKm2(g)).toBeGreaterThan(1.1);
    expect(areaKm2(g)).toBeLessThan(1.25);
    expect(bboxOf(g)).toEqual({ minLat: 20, maxLat: 20.01, minLng: 73.78, maxLng: 73.79 });
  });

  it('normalize: open ring closed, duplicate points dropped, Feature / FeatureCollection unwrapped', () => {
    const open = normalizeArea({ type: 'Polygon', coordinates: [square.slice(0, 4)] }, 100);
    expect(open.issues).toEqual([]);
    expect((open.geometry as { coordinates: number[][][] }).coordinates[0]).toHaveLength(5);
    const fc = normalizeArea(
      {
        type: 'FeatureCollection',
        features: [{ type: 'Feature', geometry: { type: 'Polygon', coordinates: [square] } }],
      },
      100,
    );
    expect(fc.geometry?.type).toBe('Polygon');
    const multi = normalizeArea(
      { type: 'MultiPolygon', coordinates: [[square], [square.map(([x, y]) => [x! + 0.1, y!])]] },
      100,
    );
    expect(multi.geometry?.type).toBe('MultiPolygon');
  });

  it('invalid shapes: bow-tie, too few points, out of range, too many vertices, not a polygon, hole outside', () => {
    const bow = [
      [73.78, 20.0],
      [73.79, 20.01],
      [73.79, 20.0],
      [73.78, 20.01],
      [73.78, 20.0],
    ];
    expect(normalizeArea({ type: 'Polygon', coordinates: [bow] }, 100).issues[0]!.code).toBe('SELF_INTERSECTION');
    expect(selfIntersection(square as [number, number][])).toBeNull();
    expect(normalizeArea({ type: 'Polygon', coordinates: [square.slice(0, 2)] }, 100).issues[0]!.code).toBe(
      'TOO_FEW_POINTS',
    );
    expect(
      normalizeArea(
        {
          type: 'Polygon',
          coordinates: [
            [
              [200, 20],
              [73.79, 20],
              [73.79, 20.01],
              [200, 20],
            ],
          ],
        },
        100,
      ).issues[0]!.code,
    ).toBe('OUT_OF_RANGE');
    expect(normalizeArea({ type: 'Polygon', coordinates: [square] }, 3).issues[0]).toEqual({
      code: 'TOO_MANY_VERTICES',
      params: { vertices: 4, max: 3 },
    });
    expect(normalizeArea({ type: 'Point', coordinates: [73, 20] }, 100).issues[0]!.code).toBe('NOT_A_POLYGON');
    const far = square.map(([x, y]) => [x! + 1, y!]);
    expect(normalizeArea({ type: 'Polygon', coordinates: [square, far] }, 100).issues[0]!.code).toBe('HOLE_OUTSIDE');
  });
});

describe('geo — KML', () => {
  it('reads placemarks with polygons, holes, multigeometry and an ExtendedData code', () => {
    const kml = `<?xml version="1.0" encoding="UTF-8"?>
<kml xmlns="http://www.opengis.net/kml/2.2"><Document>
 <Placemark><name>Nashik &amp; Co</name>
  <ExtendedData><Data name="code"><value>NSK</value></Data></ExtendedData>
  <Polygon><outerBoundaryIs><LinearRing><coordinates>
   73.78,20.0,0 73.79,20.0,0 73.79,20.01,0 73.78,20.01,0 73.78,20.0,0
  </coordinates></LinearRing></outerBoundaryIs>
  <innerBoundaryIs><LinearRing><coordinates>73.783,20.003 73.787,20.003 73.787,20.007 73.783,20.003</coordinates></LinearRing></innerBoundaryIs>
  </Polygon></Placemark>
 <Placemark><name>Pune</name><MultiGeometry>
  <Polygon><outerBoundaryIs><LinearRing><coordinates>73.8,18.5 73.9,18.5 73.9,18.6 73.8,18.5</coordinates></LinearRing></outerBoundaryIs></Polygon>
  <Polygon><outerBoundaryIs><LinearRing><coordinates>74.0,18.5 74.1,18.5 74.1,18.6 74.0,18.5</coordinates></LinearRing></outerBoundaryIs></Polygon>
 </MultiGeometry></Placemark>
 <Placemark><name>Pin</name><Point><coordinates>73.8,20.0</coordinates></Point></Placemark>
</Document></kml>`;
    const pms = parseKml(kml);
    expect(pms).toHaveLength(2);
    expect(pms[0]).toMatchObject({ name: 'Nashik & Co', code: 'NSK' });
    const a = normalizeArea(pms[0]!.geometry, 100);
    expect(a.issues).toEqual([]);
    expect((a.geometry as { coordinates: unknown[] }).coordinates).toHaveLength(2);
    expect(pointInGeometry(20.004, 73.786, a.geometry!)).toBe(false); // in the (triangle) hole
    const b = normalizeArea(pms[1]!.geometry, 100);
    expect(b.geometry?.type).toBe('MultiPolygon');
    expect(pms[1]!.code).toBeNull();
  });
});
