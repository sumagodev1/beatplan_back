import { createHash } from 'node:crypto';

/** Minimal JPEG (SOI + APP1 Exif + EOI) with DateTimeOriginal and a GPS position — for EXIF / sniffing tests. */
export function jpegWithExif(o: { takenAt?: string; lat?: number; lng?: number; pad?: string } = {}): Buffer {
  const t = Buffer.alloc(178);
  t.write('II', 0, 'latin1');
  t.writeUInt16LE(42, 2);
  t.writeUInt32LE(8, 4);
  // IFD0 @8: ExifIFD pointer, GPS pointer
  t.writeUInt16LE(2, 8);
  const entry = (at: number, tag: number, type: number, count: number, value: number) => {
    t.writeUInt16LE(tag, at);
    t.writeUInt16LE(type, at + 2);
    t.writeUInt32LE(count, at + 4);
    t.writeUInt32LE(value, at + 8);
  };
  entry(10, 0x8769, 4, 1, 38);
  entry(22, 0x8825, 4, 1, 76);
  t.writeUInt32LE(0, 34);
  // Exif IFD @38: DateTimeOriginal (ASCII 20) @56
  t.writeUInt16LE(1, 38);
  entry(40, 0x9003, 2, 20, 56);
  t.writeUInt32LE(0, 52);
  t.write(`${(o.takenAt ?? '2026-12-21T10:00:00').replace('T', ' ').replace(/-/g, ':').slice(0, 19)}\0`, 56, 'latin1');
  // GPS IFD @76
  t.writeUInt16LE(4, 76);
  const lat = o.lat ?? 19.9975;
  const lng = o.lng ?? 73.7898;
  entry(78, 1, 2, 2, 0);
  t.write(lat < 0 ? 'S' : 'N', 86, 'latin1');
  entry(90, 2, 5, 3, 130);
  entry(102, 3, 2, 2, 0);
  t.write(lng < 0 ? 'W' : 'E', 110, 'latin1');
  entry(114, 4, 5, 3, 154);
  t.writeUInt32LE(0, 126);
  const rat = (at: number, deg: number) => {
    const a = Math.abs(deg);
    const d = Math.floor(a);
    const m = Math.floor((a - d) * 60);
    const s = Math.round(((a - d) * 60 - m) * 60 * 1000);
    t.writeUInt32LE(d, at);
    t.writeUInt32LE(1, at + 4);
    t.writeUInt32LE(m, at + 8);
    t.writeUInt32LE(1, at + 12);
    t.writeUInt32LE(s, at + 16);
    t.writeUInt32LE(1000, at + 20);
  };
  rat(130, lat);
  rat(154, lng);
  const app1Body = Buffer.concat([Buffer.from('Exif\0\0', 'latin1'), t]);
  const len = Buffer.alloc(2);
  len.writeUInt16BE(app1Body.length + 2);
  return Buffer.concat([
    Buffer.from([0xff, 0xd8, 0xff, 0xe1]),
    len,
    app1Body,
    Buffer.from(o.pad ?? '', 'latin1'),
    Buffer.from([0xff, 0xd9]),
  ]);
}

/** A JPEG without EXIF (SOI + a comment segment + EOI). */
export function plainJpeg(text = 'beatplan'): Buffer {
  const c = Buffer.from(text, 'latin1');
  const len = Buffer.alloc(2);
  len.writeUInt16BE(c.length + 2);
  return Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xfe]), len, c, Buffer.from([0xff, 0xd9])]);
}

export const sha256 = (b: Buffer) => createHash('sha256').update(b).digest('hex');
