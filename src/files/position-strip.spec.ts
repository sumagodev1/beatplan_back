import { jpegWithExif, plainJpeg } from '../../test/support/files.js';
import { chunk, heic, png, riff, webp } from '../../test/support/images.js';
import { readJpegExif } from './content.js';
import { imageKind, stripPositions } from './position-strip.js';

/** The TIFF block (EXIF) of the test JPEG: a GPS directory with latitude and longitude */
const tiff = () => Buffer.from(jpegWithExif().subarray(12, 12 + 178));

const xmp = (inner: string) =>
  `<?xpacket begin=""?><x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF><rdf:Description ${inner}</rdf:Description></rdf:RDF></x:xmpmeta><?xpacket end="w"?>`;
function jpegWithXmp(text: string): Buffer {
  const body = Buffer.from(`http://ns.adobe.com/xap/1.0/\0${text}`, 'latin1');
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
});
