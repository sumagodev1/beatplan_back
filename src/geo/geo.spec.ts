import {
  areaKm2,
  bboxOf,
  circleBBox,
  distanceM,
  normalizeArea,
  geometriesOverlap,
  KmlError,
  parseKml,
  pointInGeometry,
  polygonsOverlap,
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
    expect(pms).toHaveLength(3);
    expect(pms[2]).toEqual({ name: 'Pin', code: null, geometry: null }); // reported NOT_A_POLYGON by the caller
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

const ms = (f: () => unknown) => {
  const t = performance.now();
  f();
  return performance.now() - t;
};

describe('geo — KML reader is linear and strict (security H3, review L3)', () => {
  it('80k unclosed Placemarks / Polygons are refused fast', () => {
    expect(ms(() => expect(() => parseKml('<Placemark>'.repeat(80_000))).toThrow(KmlError))).toBeLessThan(200);
    const polys = `<kml><Placemark>${'<Polygon>'.repeat(80_000)}</Placemark></kml>`;
    expect(ms(() => expect(() => parseKml(polys)).toThrow(KmlError))).toBeLessThan(200);
    expect(() => parseKml('<kml><Placemark><name>x</Placemark></kml>')).toThrow(/Mismatched/);
  });

  it('refuses DOCTYPE / ENTITY declarations', () => {
    const xxe = '<?xml version="1.0"?><!DOCTYPE kml [<!ENTITY x SYSTEM "file:///etc/passwd">]><kml>&x;</kml>';
    expect(() => parseKml(xxe)).toThrow(KmlError);
  });

  it('accepts "lng, lat" spacing, CDATA names, and takes the Placemark\'s own <name>', () => {
    const kml = `<kml><Placemark><ExtendedData><SchemaData><SimpleData name="CODE">P1</SimpleData>
      <SimpleData name="name">nested</SimpleData></SchemaData></ExtendedData>
      <Folder><name>nested name</name></Folder><name><![CDATA[Zone <A>]]></name>
      <Polygon><outerBoundaryIs><LinearRing><coordinates>
        73.78, 20.0  73.79 ,20.0
        73.79 , 20.01 73.78,20.01,0 73.78, 20.0
      </coordinates></LinearRing></outerBoundaryIs></Polygon></Placemark></kml>`;
    const [p] = parseKml(kml);
    expect(p).toMatchObject({ name: 'Zone <A>', code: 'P1' });
    expect((p!.geometry as { coordinates: number[][][] }).coordinates[0]).toEqual([
      [73.78, 20],
      [73.79, 20],
      [73.79, 20.01],
      [73.78, 20.01],
      [73.78, 20],
    ]);
    expect(normalizeArea(p!.geometry, 100).issues).toEqual([]);
  });
});

describe('geo — validation cost and stricter shapes (security M7, review L2)', () => {
  const circle = (n: number, r = 0.1, cx = 73.8, cy = 20): number[][] => {
    const ring = Array.from({ length: n }, (_, i) => {
      const a = (2 * Math.PI * i) / n;
      return [cx + r * Math.cos(a), cy + r * Math.sin(a)];
    });
    return [...ring, ring[0]!];
  };

  it('over-cap input is refused before any per-ring work (30k vertices, cap 2000)', () => {
    const big = { type: 'Polygon', coordinates: [circle(30_000)] };
    let res: ReturnType<typeof normalizeArea> | undefined;
    expect(ms(() => (res = normalizeArea(big, 2000)))).toBeLessThan(20);
    expect(res!.issues).toEqual([{ code: 'TOO_MANY_VERTICES', params: { vertices: 30_000, max: 2000 } }]);
  });

  it('a 5000-vertex ring with a 1000-vertex hole validates fast', () => {
    const g = { type: 'Polygon', coordinates: [circle(5000), circle(1000, 0.02)] };
    let res: ReturnType<typeof normalizeArea> | undefined;
    expect(ms(() => (res = normalizeArea(g, 6000)))).toBeLessThan(300);
    expect(res!.issues).toEqual([]);
  });

  it('collinear back-tracking spike is a self-intersection', () => {
    const spike = [
      [73.78, 20.0],
      [73.79, 20.0],
      [73.8, 20.0],
      [73.785, 20.0], // back along the same line
      [73.78, 20.01],
      [73.78, 20.0],
    ] as [number, number][];
    expect(selfIntersection(spike)).not.toBeNull();
    expect(normalizeArea({ type: 'Polygon', coordinates: [spike] }, 100).issues[0]!.code).toBe('SELF_INTERSECTION');
  });

  it('a hole crossing a concave outer ring (all hole vertices inside) is HOLE_OUTSIDE', () => {
    // U shape: the notch is open at the top between x 73.783..73.787
    const u = [
      [73.78, 20.0],
      [73.79, 20.0],
      [73.79, 20.01],
      [73.787, 20.01],
      [73.787, 20.004],
      [73.783, 20.004],
      [73.783, 20.01],
      [73.78, 20.01],
      [73.78, 20.0],
    ];
    // hole spans the notch: its 4 vertices sit in the two arms, its top edge crosses the notch
    const hole = [
      [73.781, 20.005],
      [73.789, 20.005],
      [73.789, 20.006],
      [73.781, 20.006],
      [73.781, 20.005],
    ];
    expect(normalizeArea({ type: 'Polygon', coordinates: [u, hole] }, 100).issues.map((i) => i.code)).toContain(
      'HOLE_OUTSIDE',
    );
  });

  it('overlapping holes and overlapping MultiPolygon parts are refused; touching parts are fine', () => {
    const h1 = [
      [73.781, 20.001],
      [73.785, 20.001],
      [73.785, 20.005],
      [73.781, 20.005],
      [73.781, 20.001],
    ];
    const h2 = h1.map(([x, y]) => [x! + 0.002, y! + 0.002]);
    expect(normalizeArea({ type: 'Polygon', coordinates: [square, h1, h2] }, 100).issues[0]!.code).toBe(
      'HOLES_OVERLAP',
    );
    const shifted = square.map(([x, y]) => [x! + 0.005, y!]);
    expect(normalizeArea({ type: 'MultiPolygon', coordinates: [[square], [shifted]] }, 100).issues[0]!.code).toBe(
      'PARTS_OVERLAP',
    );
    expect(normalizeArea({ type: 'MultiPolygon', coordinates: [[square], [square]] }, 100).issues[0]!.code).toBe(
      'PARTS_OVERLAP',
    );
    const touching = square.map(([x, y]) => [x! + 0.01, y!]);
    expect(normalizeArea({ type: 'MultiPolygon', coordinates: [[square], [touching]] }, 100).issues).toEqual([]);
  });

  it('polygonsOverlap / geometriesOverlap: crossing, containment, disjoint, touching', () => {
    const sq = square as [number, number][];
    const inner = h(0.002);
    function h(d: number) {
      return sq.map(([x, y]) => [x + (x === 73.78 ? d : -d), y + (y === 20.0 ? d : -d)] as [number, number]);
    }
    expect(polygonsOverlap(sq, inner)).toBe(true);
    expect(polygonsOverlap(inner, sq)).toBe(true);
    expect(
      polygonsOverlap(
        sq,
        sq.map(([x, y]) => [x + 0.005, y] as [number, number]),
      ),
    ).toBe(true);
    expect(
      polygonsOverlap(
        sq,
        sq.map(([x, y]) => [x + 0.01, y] as [number, number]),
      ),
    ).toBe(false);
    expect(
      polygonsOverlap(
        sq,
        sq.map(([x, y]) => [x + 1, y] as [number, number]),
      ),
    ).toBe(false);
    expect(
      geometriesOverlap(
        { type: 'Polygon', coordinates: [sq] },
        { type: 'MultiPolygon', coordinates: [[sq.map(([x, y]) => [x + 1, y] as [number, number])], [inner]] },
      ),
    ).toBe(true);
  });
});
