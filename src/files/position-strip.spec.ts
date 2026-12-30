import { jpegWithExif, plainJpeg } from '../../test/support/files.js';
import { chunk, heic, png, riff, webp } from '../../test/support/images.js';
import { readJpegExif } from './content.js';
import { imageKind, stripPositions } from './position-strip.js';

/** The TIFF block (EXIF) of the test JPEG: a GPS directory with latitude and longitude */
const tiff = () => Buffer.from(jpegWithExif().subarray(12, 12 + 178));

const xmp = (inner: string) =>
  `<?xpacket begin=""?><x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF><rdf:Description ${inner}</rdf:Description></rdf:RDF></x:xmpmeta><?xpacket end="w"?>`;
function jpegWithXmp(text: string | Buffer): Buffer {
  const body = Buffer.concat([
    Buffer.from('http://ns.adobe.com/xap/1.0/\0', 'latin1'),
    Buffer.isBuffer(text) ? text : Buffer.from(text, 'latin1'),
  ]);
  const len = Buffer.alloc(2);
  len.writeUInt16BE(body.length + 2);
  return Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe1]), len, body, Buffer.from([0xff, 0xd9])]);
}

/** The GPS directory of a TIFF block within `b` (at `at`): its number of entries */
const gpsEntries = (b: Buffer, at: number) => b.readUInt16LE(at + 76);

describe('a photo without its position (§4.2d)', () => {
  it('JPEG: the GPS directory is emptied, the rest of the file and the original stay', () => {
    const original = jpegWithExif();
    const copy = Buffer.from(original);
    const r = stripPositions(original);
    expect(r.kind).toBe('STRIPPED');
    if (r.kind !== 'STRIPPED') return;
    expect(original.equals(copy)).toBe(true);
    expect(r.body.length).toBe(original.length);
    expect(readJpegExif(original)).toMatchObject({ lat: expect.any(Number) as number });
    expect(readJpegExif(r.body)).toMatchObject({ lat: null, lng: null, takenAt: '2026-12-21T10:00:00' });
    expect(gpsEntries(r.body, 12)).toBe(0);
    // nothing of the coordinates is left in the bytes (rationals of 19° 59′ and 73° 47′)
    expect(r.body.subarray(12 + 130, 12 + 178).every((x) => x === 0)).toBe(true);
    expect(stripPositions(r.body).kind).toBe('NONE');
  });

  it('JPEG without a position: nothing to remove, the original is delivered', () => {
    expect(stripPositions(plainJpeg()).kind).toBe('NONE');
  });

  it('PNG with eXIf, WebP with EXIF, HEIC with an Exif item: each emptied in place', () => {
    const cases: [string, Buffer, number][] = [];
    const p = png(chunk('eXIf', tiff()));
    cases.push(['png', p, p.indexOf('eXIf') + 4]);
    const w = webp(riff('EXIF', Buffer.concat([Buffer.from('Exif\0\0', 'latin1'), tiff()])));
    cases.push(['webp', w, w.indexOf('EXIF') + 8 + 6]);
    const h = heic(tiff());
    cases.push(['heif', h, h.lastIndexOf('Exif\0\0') + 6]);
    for (const [kind, file, at] of cases) {
      expect(imageKind(file)).toBe(kind);
      expect(gpsEntries(file, at)).toBe(4);
      const r = stripPositions(file);
      expect(r.kind, kind).toBe('STRIPPED');
      if (r.kind !== 'STRIPPED') continue;
      expect(r.body.length).toBe(file.length);
      expect(gpsEntries(r.body, at)).toBe(0);
      expect(gpsEntries(file, at)).toBe(4);
      expect(stripPositions(r.body).kind).toBe('NONE');
    }
  });

  it('the same formats without a position: nothing to remove', () => {
    expect(stripPositions(png()).kind).toBe('NONE');
    expect(stripPositions(webp()).kind).toBe('NONE');
  });

  it('XMP: every GPS value becomes spaces, as attribute and as element', () => {
    const file = jpegWithXmp(
      xmp(
        'exif:GPSLatitude="19,59.85N" exif:GPSLongitude="73,47.388E" tiff:Make="X"><exif:GPSAltitude>560/1</exif:GPSAltitude>',
      ),
    );
    const r = stripPositions(file);
    expect(r.kind).toBe('STRIPPED');
    if (r.kind !== 'STRIPPED') return;
    const text = r.body.toString('latin1');
    expect(text).not.toMatch(/19,59|73,47|560\/1/);
    expect(text).toContain('tiff:Make="X"');
    expect(text).toContain(`exif:GPSLatitude="${' '.repeat('19,59.85N'.length)}"`);
    expect(r.body.length).toBe(file.length);
  });

  it('what can not be read for sure is refused, never delivered as it is', () => {
    const zipped = png(chunk('zTXt', Buffer.from('Raw profile type exif\0\0x', 'latin1')));
    const broken = Buffer.from(jpegWithExif());
    broken.writeUInt32LE(5000, 12 + 4); // IFD0 beyond the block
    const elsewhere = heic(tiff(), { method: 1 }); // the Exif item in idat
    expect(stripPositions(zipped).kind).toBe('UNREADABLE');
    expect(stripPositions(broken).kind).toBe('UNREADABLE');
    expect(stripPositions(elsewhere).kind).toBe('UNREADABLE');
    expect(stripPositions(Buffer.from('not an image')).kind).toBe('UNREADABLE');
    expect(stripPositions(jpegWithXmp('<x:xmpmeta never closed')).kind).toBe('UNREADABLE');
  });
  describe('review of B6d (a24b): XMP in every form, what lies behind the picture, time', () => {
    const P = 'exif:GPSLatitude="18,7.4074N" exif:GPSLongitude="74,39.2593E"';
    /** what a caller without the right gets: the copy, the original when nothing was found, nothing when refused */
    const out = (b: Buffer) => {
      const r = stripPositions(b);
      return r.kind === 'STRIPPED' ? r.body : r.kind === 'NONE' ? b : null;
    };
    const cases: [string, Buffer, string][] = [
      [
        'no xmpmeta wrapper',
        jpegWithXmp(`<?xpacket begin=""?><rdf:RDF><rdf:Description ${P}/></rdf:RDF><?xpacket end="w"?>`),
        '18,7.4074N',
      ],
      ['only rdf:RDF', jpegWithXmp(`<rdf:RDF><rdf:Description ${P}/></rdf:RDF>`), '18,7.4074N'],
      [
        'wrapper with another prefix',
        jpegWithXmp(`<xmp:xmpmeta xmlns:xmp="adobe:ns:meta/"><rdf:RDF><rdf:Description ${P}/></rdf:RDF></xmp:xmpmeta>`),
        '18,7.4074N',
      ],
      ['upper case', jpegWithXmp(`<X:XMPMETA><RDF:RDF><rdf:Description ${P}/></RDF:RDF></X:XMPMETA>`), '18,7.4074N'],
      [
        'GpsLatitude of a drone',
        jpegWithXmp(
          '<x:xmpmeta><rdf:RDF><rdf:Description drone-dji:GpsLatitude="18.123457" drone-dji:GpsLongtitude="74.654321"/></rdf:RDF></x:xmpmeta>',
        ),
        '18.123457',
      ],
      [
        'as elements with a structure',
        jpegWithXmp(
          '<x:xmpmeta><rdf:RDF><rdf:Description><exif:GPSLatitude>18,7.4074N</exif:GPSLatitude><Iptc4xmpExt:LocationCreated><rdf:Bag><rdf:li exif:GPSLongitude="74,39.2593E"/></rdf:Bag></Iptc4xmpExt:LocationCreated><exif:GPSAltitude><rdf:Seq><rdf:li>18,7.4074N</rdf:li></rdf:Seq></exif:GPSAltitude></rdf:Description></rdf:RDF></x:xmpmeta>',
        ),
        '18,7.4074N',
      ],
    ];
    it.each(cases)('%s: no position in what goes out', (_name, file, needle) => {
      const r = out(file);
      expect(r).not.toBeNull();
      expect(r!.includes(needle)).toBe(false);
      expect(r!.toString('latin1')).not.toContain('74,39.2593E');
    });

    it('XMP in UTF-16 or UTF-32 is refused', () => {
      const text = `<x:xmpmeta><rdf:RDF><rdf:Description ${P}/></rdf:RDF></x:xmpmeta>`;
      const be = Buffer.from(text, 'utf16le').swap16();
      expect(stripPositions(jpegWithXmp(Buffer.from(text, 'utf16le'))).kind).toBe('UNREADABLE');
      expect(stripPositions(jpegWithXmp(be)).kind).toBe('UNREADABLE');
      const u32 = Buffer.alloc(text.length * 4);
      for (let i = 0; i < text.length; i++) u32.writeUInt32LE(text.charCodeAt(i), i * 4);
      expect(stripPositions(jpegWithXmp(u32)).kind).toBe('UNREADABLE');
    });

    it('a packet that is not UTF-8, or a GPS name whose value is not found, is refused', () => {
      expect(stripPositions(jpegWithXmp(`<x:xmpmeta>\xff\xfe ${P}</x:xmpmeta>`)).kind).toBe('UNREADABLE');
      expect(
        stripPositions(jpegWithXmp('<x:xmpmeta><rdf:Description exif:GPSLatitude 18,7.4074N/></x:xmpmeta>')).kind,
      ).toBe('UNREADABLE');
      expect(stripPositions(jpegWithXmp('<x:xmpmeta><exif:GPSLatitude>18,7.4074N</x:xmpmeta>')).kind).toBe(
        'UNREADABLE',
      );
    });

    it('"gps" in a text or a namespace is no position; the picture goes out as it is', () => {
      const file = jpegWithXmp(
        '<x:xmpmeta xmlns:gps="http://example.com/gps/"><rdf:Description dc:title="GPS test shot"/></x:xmpmeta>',
      );
      expect(stripPositions(file).kind).toBe('NONE');
    });

    it('a second picture behind the first (MPF) is cut off with its EXIF', () => {
      const first = Buffer.concat([
        Buffer.from([0xff, 0xd8, 0xff, 0xda, 0, 2, 1, 2, 0xff, 0x00, 3, 0xff, 0xd0, 4]),
        Buffer.from([0xff, 0xd9]),
      ]);
      const both = Buffer.concat([first, jpegWithExif()]);
      const r = stripPositions(both);
      expect(r.kind).toBe('STRIPPED');
      expect(r.kind === 'STRIPPED' && r.body.equals(first)).toBe(true);
    });

    it('the video of a motion photo behind the picture is cut off', () => {
      const mp4 = Buffer.concat([
        Buffer.from([0, 0, 0, 24]),
        Buffer.from('ftypmp42........isom'),
        Buffer.from('\u00a9xyz\0\x12+18.1234+074.6543/', 'latin1'),
      ]);
      const r = out(Buffer.concat([jpegWithExif(), mp4]));
      expect(r!.includes('+18.1234+074.6543')).toBe(false);
      expect(r!.length).toBe(jpegWithExif().length);
      expect(readJpegExif(r!)).toMatchObject({ lat: null, lng: null });
    });

    it('time grows with the length only: 1 MB of each pattern of the review, and 20 MB of picture', () => {
      const iTXt = (text: string) => png(chunk('iTXt', Buffer.from(`XML:com.adobe.xmp\0\0\0\0\0${text}`, 'latin1')));
      const mb = 1024 * 1024;
      const files: [string, Buffer][] = [
        ['a-a-a', iTXt(`<x:xmpmeta>${'a-'.repeat(mb / 2)}</x:xmpmeta>`)],
        ['<a:GPS ', iTXt(`<x:xmpmeta>${'<a:GPS '.repeat(Math.ceil(mb / 7))}</x:xmpmeta>`)],
        ['a:GPS=', iTXt(`<x:xmpmeta>${' a:GPSx='.repeat(Math.ceil(mb / 8))}</x:xmpmeta>`)],
        [
          'behind a JPEG',
          Buffer.concat([jpegWithExif(), Buffer.from(`<x:xmpmeta>${'<a:GPS '.repeat(Math.ceil(mb / 7))}</x:xmpmeta>`)]),
        ],
        [
          '20 MB picture',
          Buffer.concat([
            jpegWithExif().subarray(0, -2),
            Buffer.from([0xff, 0xda, 0, 2]),
            Buffer.alloc(20 * mb, 0x55),
            Buffer.from([0xff, 0xd9]),
          ]),
        ],
      ];
      for (const [name, file] of files) {
        const t = performance.now();
        const r = stripPositions(file);
        expect(performance.now() - t, `${name}: ${r.kind}`).toBeLessThan(1000);
      }
      // a packet larger than the limit is refused
      expect(stripPositions(iTXt(`<x:xmpmeta>${'a'.repeat(3 * mb)}</x:xmpmeta>`)).kind).toBe('UNREADABLE');
    });
  });
});
