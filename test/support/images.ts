/**
 * Small images in each format with a position in their metadata, for the tests of photos without their position (§4.2d):
 * PNG (eXIf chunk), WebP (EXIF chunk) and HEIC (an Exif item found by iinf and iloc).
 */
export function chunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  return Buffer.concat([len, Buffer.from(type, 'latin1'), data, Buffer.alloc(4)]);
}
export const png = (...chunks: Buffer[]) =>
  Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', Buffer.alloc(13)),
    ...chunks,
    chunk('IEND', Buffer.alloc(0)),
  ]);

export function riff(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32LE(data.length);
  return Buffer.concat([Buffer.from(type, 'latin1'), len, data, data.length & 1 ? Buffer.alloc(1) : Buffer.alloc(0)]);
}
export const webp = (...chunks: Buffer[]) => {
  const body = Buffer.concat([Buffer.from('WEBP', 'latin1'), riff('VP8X', Buffer.alloc(10)), ...chunks]);
  const len = Buffer.alloc(4);
  len.writeUInt32LE(body.length);
  return Buffer.concat([Buffer.from('RIFF', 'latin1'), len, body]);
};

function box(type: string, ...parts: Buffer[]): Buffer {
  const body = Buffer.concat(parts);
  const size = Buffer.alloc(4);
  size.writeUInt32BE(body.length + 8);
  return Buffer.concat([size, Buffer.from(type, 'latin1'), body]);
}
const u16 = (n: number) => {
  const b = Buffer.alloc(2);
  b.writeUInt16BE(n);
  return b;
};
const u32 = (n: number) => {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(n);
  return b;
};
/** A HEIF file whose Exif item (id 1) lies in `mdat`, found by `iinf` and `iloc` (construction method 0) */
export function heic(exif: Buffer, o: { method?: number } = {}): Buffer {
  const item = Buffer.concat([u32(6), Buffer.from('Exif\0\0', 'latin1'), exif]);
  const ftyp = box('ftyp', Buffer.from('heic', 'latin1'), u32(0), Buffer.from('mif1heic', 'latin1'));
  const infe = box('infe', Buffer.from([2, 0, 0, 0]), u16(1), u16(0), Buffer.from('Exif', 'latin1'), Buffer.from('\0'));
  const iinf = box('iinf', Buffer.alloc(4), u16(1), infe);
  const iloc = (offset: number) =>
    o.method === undefined
      ? box('iloc', Buffer.alloc(4), u16(0x4400), u16(1), u16(1), u16(0), u16(1), u32(offset), u32(item.length))
      : box(
          'iloc',
          Buffer.from([1, 0, 0, 0]),
          u16(0x4400),
          u16(1),
          u16(1),
          u16(o.method),
          u16(0),
          u16(1),
          u32(offset),
          u32(item.length),
        );
  const meta = (offset: number) => box('meta', Buffer.alloc(4), iinf, iloc(offset));
  const head = ftyp.length + meta(0).length + 8;
  return Buffer.concat([ftyp, meta(head), box('mdat', item)]);
}
