/**
 * §4.2d (B6d): an image without the place where it was taken, for callers who may not see the position of its uploader.
 *
 * Removed are the GPS block of the EXIF data (JPEG APP1, PNG eXIf, WebP EXIF, HEIC Exif item) and every GPS value of an
 * XMP packet. Nothing is moved: the GPS directory gets no entries and its values become zero bytes, an XMP value becomes
 * spaces of the same length. So picture, orientation, colours and every offset of the container stay as they are.
 *
 * `UNREADABLE` when the metadata can't be read for sure (unknown or damaged container, compressed metadata, an Exif item
 * stored elsewhere than in the file): the caller then gets 409 `POSITION_NOT_REMOVABLE`, never the original.
 */
export type Stripped = { kind: 'NONE' } | { kind: 'STRIPPED'; body: Buffer } | { kind: 'UNREADABLE' };

class Unreadable extends Error {}
const fail = (): never => {
  throw new Unreadable();
};

/** Size in bytes of one value of a TIFF field type (0: unknown type). */
const TYPE_SIZE: Record<number, number> = {
  1: 1,
  2: 1,
  3: 2,
  4: 4,
  5: 8,
  6: 1,
  7: 1,
  8: 2,
  9: 4,
  10: 8,
  11: 4,
  12: 8,
  13: 4,
};
const GPS_IFD_TAG = 0x8825;

/**
 * The GPS directory of one TIFF block (EXIF) emptied in place. `t` is a view on the file's bytes, from the byte order mark.
 * Returns whether something was there.
 */
function emptyGpsIfd(t: Buffer): boolean {
  if (t.length < 8) fail();
  const le = t.toString('latin1', 0, 2) === 'II';
  if (!le && t.toString('latin1', 0, 2) !== 'MM') fail();
  const u16 = (o: number) => {
    if (o < 0 || o + 2 > t.length) fail();
    return le ? t.readUInt16LE(o) : t.readUInt16BE(o);
  };
  const u32 = (o: number) => {
    if (o < 0 || o + 4 > t.length) fail();
    return le ? t.readUInt32LE(o) : t.readUInt32BE(o);
  };
  if (u16(2) !== 42) fail();
  const ifd0 = u32(4);
  const n0 = u16(ifd0);
  let gps = 0;
  for (let i = 0; i < n0; i++) if (u16(ifd0 + 2 + i * 12) === GPS_IFD_TAG) gps = u32(ifd0 + 2 + i * 12 + 8);
  if (!gps) return false;
  const n = u16(gps);
  if (gps + 2 + n * 12 + 4 > t.length) fail();
  const found = n > 0;
  for (let i = 0; i < n; i++) {
    const e = gps + 2 + i * 12;
    const size = (TYPE_SIZE[u16(e + 2)] ?? fail()) * u32(e + 4);
    if (size > 4) {
      const at = u32(e + 8);
      if (at + size > t.length) fail();
      t.fill(0, at, at + size);
    }
  }
  t.fill(0, gps + 2, gps + 2 + n * 12);
  if (le) t.writeUInt16LE(0, gps);
  else t.writeUInt16BE(0, gps);
  return found;
}

/** A TIFF block that may start with "Exif\0\0" (WebP, HEIC after its offset). */
function exifBlock(b: Buffer): boolean {
  return emptyGpsIfd(b.toString('latin1', 0, 6) === 'Exif\0\0' ? b.subarray(6) : b);
}

/**
 * XMP (P11 review of B6d): packets are found by any of their marks, without regard to case or the prefix of the wrapper
 * (`<?xpacket`, `…:xmpmeta`, `<rdf:RDF`); every name `prefix:…gps…` in them (exif:GPSLatitude, drone-dji:GpsLatitude)
 * gets its value blanked. Every search is bounded, so the time grows with the length of the file only. A packet that is
 * not UTF-8 (UTF-16 or UTF-32), larger than `XMP_MAX`, without its end, or with a GPS name whose value can't be found
 * makes the image UNREADABLE.
 */
const XMP_MAX = 2 * 1024 * 1024;
/** How far a name is looked for before "gps", and a value after it */
const NAME_MAX = 128;
const VALUE_MAX = 4096;
/** Start mark of a packet → its end mark (all lower case) */
const XMP_MARKS: [start: string, end: string][] = [
  ['<?xpacket begin', '<?xpacket end'],
  ['xmpmeta', 'xmpmeta>'],
  ['<rdf:rdf', '</rdf:rdf>'],
];
const encodedMarks = (() => {
  const out: string[] = [];
  for (const w of ['xmpmeta', 'rdf:rdf', '?xpacket'])
    for (const width of [2, 4] as const)
      for (const le of [true, false]) {
        const b = Buffer.alloc(w.length * width);
        for (let i = 0; i < w.length; i++) b[i * width + (le ? 0 : width - 1)] = w.charCodeAt(i);
        out.push(b.toString('latin1'));
      }
  return out;
})();
const NAME_CHAR = /[a-z0-9_.-]/;
const isName = (c: string | undefined) => !!c && NAME_CHAR.test(c);
const isSpace = (c: string | undefined) => c === ' ' || c === '\t' || c === '\n' || c === '\r';

/** The packets of the file: [start, end) in bytes; merged where they overlap. */
function xmpPackets(lower: string): [number, number][] {
  for (const m of encodedMarks) if (lower.includes(m)) fail(); // XMP in UTF-16 / UTF-32: not read here
  const found: [number, number][] = [];
  for (const [start, end] of XMP_MARKS) {
    let from = 0;
    for (;;) {
      const at = lower.indexOf(start, from);
      if (at < 0) break;
      const stop = lower.indexOf(end, at + start.length);
      if (stop < 0 || stop - at > XMP_MAX) fail();
      found.push([at, stop + end.length]);
      from = stop + end.length;
    }
  }
  found.sort((x, y) => x[0] - y[0]);
  const merged: [number, number][] = [];
  for (const r of found) {
    const last = merged.at(-1);
    if (last && r[0] <= last[1]) last[1] = Math.max(last[1], r[1]);
    else merged.push([...r]);
  }
  return merged;
}

/** GPS values of the XMP packets become spaces of the same length. */
function blankXmp(b: Buffer): boolean {
  const s = b.toString('latin1');
  const lower = s.toLowerCase();
  let found = false;
  const blank = (from: number, to: number) => {
    if (!s.slice(from, to).trim()) return;
    found = true;
    b.fill(0x20, from, to);
  };
  for (const [start, end] of xmpPackets(lower)) {
    // a packet must be UTF-8 to be read here
    try {
      new TextDecoder('utf-8', { fatal: true }).decode(b.subarray(start, end));
    } catch {
      fail();
    }
    let at = start;
    for (;;) {
      const g = lower.indexOf('gps', at);
      if (g < 0 || g >= end) break;
      // the whole name around "gps", at most NAME_MAX back and forth
      let n0 = g;
      while (n0 > start && g - n0 < NAME_MAX && (isName(lower[n0 - 1]) || lower[n0 - 1] === ':')) n0--;
      let n1 = g + 3;
      while (n1 < end && n1 - g < NAME_MAX && isName(lower[n1])) n1++;
      at = n1;
      const name = lower.slice(n0, n1);
      // "gps" in a value or a text, or in a prefix: no GPS field (a field is `prefix:…gps…`)
      if (!name.includes(':') || !name.slice(name.lastIndexOf(':') + 1).includes('gps')) continue;
      if (lower[n0 - 1] === '/' && lower[n0 - 2] === '<') continue; // a closing tag
      if (lower.startsWith('xmlns:', n0)) {
        // a namespace called gps: its URI is no position, nothing to do
        continue;
      }
      let p = n1;
      while (p < end && p - n1 < 16 && isSpace(lower[p])) p++;
      if (lower[n0 - 1] === '<') {
        // element: <prefix:GPS…  …>value</prefix:GPS…>, the value may be a structure (rdf:Seq …)
        const close = lower.indexOf('>', p);
        if (close < 0 || close - p > VALUE_MAX) fail();
        if (lower[close - 1] === '/') {
          at = close;
          continue; // empty element; its attributes are found on their own
        }
        const endTag = lower.indexOf(`</${name}`, close);
        if (endTag < 0 || endTag - close > VALUE_MAX) fail();
        // every text between the tags inside
        let t = close + 1;
        while (t < endTag) {
          const lt = lower.indexOf('<', t);
          const stop = lt < 0 || lt > endTag ? endTag : lt;
          blank(t, stop);
          if (stop === endTag) break;
          const gt = lower.indexOf('>', stop);
          if (gt < 0 || gt > endTag) fail();
          // attributes of an inner element (rdf:value="…"): their values too
          const inner = lower.slice(stop, gt);
          for (let q = inner.indexOf('="'); q >= 0; q = inner.indexOf('="', q + 2)) {
            const v0 = stop + q + 2;
            const v1 = lower.indexOf('"', v0);
            if (v1 < 0 || v1 > gt) fail();
            blank(v0, v1);
          }
          t = gt + 1;
        }
        at = endTag;
        continue;
      }
      if (lower[p] !== '=') fail(); // a GPS name that is neither an attribute nor an element: not read here
      p++;
      while (p < end && p - n1 < 32 && isSpace(lower[p])) p++;
      const quote = lower[p] === '"' || lower[p] === "'" ? lower[p]! : fail();
      const v1 = lower.indexOf(quote, p + 1);
      if (v1 < 0 || v1 - p > VALUE_MAX) fail();
      blank(p + 1, v1);
      at = v1 + 1;
    }
  }
  return found;
}

/** The EXIF GPS blocks of the first picture emptied; returns what was found and where the first picture ends. */
function jpeg(b: Buffer): { found: boolean; end: number } {
  let found = false;
  let off = 2;
  for (;;) {
    if (off + 2 > b.length || b[off] !== 0xff) fail();
    const marker = b[off + 1]!;
    if (marker === 0xd9) return { found, end: off + 2 };
    if (marker === 0xff) {
      off += 1; // fill byte
      continue;
    }
    if (off + 4 > b.length) fail();
    const len = b.readUInt16BE(off + 2);
    if (len < 2 || off + 2 + len > b.length) fail();
    if (marker === 0xe1 && b.toString('latin1', off + 4, off + 10) === 'Exif\0\0')
      found = emptyGpsIfd(b.subarray(off + 10, off + 2 + len)) || found;
    off += 2 + len;
    if (marker === 0xda) off = scanEnd(b, off); // entropy-coded data up to the next marker
  }
}

/** The next marker after entropy-coded data: 0xFF followed by neither 0x00 (a stuffed byte) nor a restart marker. */
function scanEnd(b: Buffer, from: number): number {
  let i = from;
  for (;;) {
    i = b.indexOf(0xff, i);
    if (i < 0 || i + 1 >= b.length) fail();
    const next = b[i + 1]!;
    if (next === 0x00 || next === 0xff || (next >= 0xd0 && next <= 0xd7)) i += next === 0xff ? 1 : 2;
    else return i;
  }
}

function png(b: Buffer): boolean {
  let found = false;
  let off = 8;
  while (off + 12 <= b.length) {
    const len = b.readUInt32BE(off);
    const type = b.toString('latin1', off + 4, off + 8);
    const data = b.subarray(off + 8, off + 8 + len);
    if (off + 12 + len > b.length) fail();
    if (type === 'eXIf') found = emptyGpsIfd(data) || found;
    // compressed text may hold EXIF or XMP that can't be read in place
    if (type === 'zTXt') fail();
    if (type === 'iTXt') {
      const k = data.indexOf(0);
      if (k < 0 || data[k + 1] !== 0) fail(); // compression flag
    }
    if (type === 'tEXt' && /exif/i.test(data.toString('latin1', 0, Math.max(0, data.indexOf(0))))) fail();
    if (type === 'IEND') return found;
    off += 12 + len;
  }
  return fail();
}

function webp(b: Buffer): boolean {
  let found = false;
  let off = 12;
  while (off + 8 <= b.length) {
    const type = b.toString('latin1', off, off + 4);
    const len = b.readUInt32LE(off + 4);
    if (off + 8 + len > b.length) fail();
    if (type === 'EXIF') found = exifBlock(b.subarray(off + 8, off + 8 + len)) || found;
    off += 8 + len + (len & 1);
  }
  return found;
}

/** ISO base media boxes of one level: type, start of the content, end. */
function boxes(b: Buffer, from: number, to: number) {
  const out: { type: string; start: number; end: number }[] = [];
  let off = from;
  while (off + 8 <= to) {
    let size = b.readUInt32BE(off);
    let head = 8;
    if (size === 1) {
      if (off + 16 > to) fail();
      size = Number(b.readBigUInt64BE(off + 8));
      head = 16;
    } else if (size === 0) size = to - off;
    if (size < head || off + size > to) fail();
    out.push({ type: b.toString('latin1', off + 4, off + 8), start: off + head, end: off + size });
    off += size;
  }
  return out;
}

function heif(b: Buffer): boolean {
  const meta = boxes(b, 0, b.length).find((x) => x.type === 'meta') ?? fail();
  const inner = boxes(b, meta.start + 4, meta.end); // full box: version and flags
  const exifItems = new Set<number>();
  const iinf = inner.find((x) => x.type === 'iinf');
  if (iinf) {
    const v = b[iinf.start]!;
    const first = iinf.start + 4 + (v === 0 ? 2 : 4);
    for (const e of boxes(b, first, iinf.end)) {
      if (e.type !== 'infe') continue;
      const ev = b[e.start]!;
      if (ev < 2) continue;
      const id = ev === 2 ? b.readUInt16BE(e.start + 4) : b.readUInt32BE(e.start + 4);
      const typeAt = e.start + 4 + (ev === 2 ? 2 : 4) + 2;
      const type = b.toString('latin1', typeAt, typeAt + 4);
      if (type === 'Exif') exifItems.add(id);
      if (type === 'mime') {
        // name, content type, content encoding (zero-terminated): XMP that is encoded can't be read in place
        const parts = b
          .subarray(typeAt + 4, e.end)
          .toString('latin1')
          .split('\0');
        if ((parts[2] ?? '').trim()) fail();
      }
    }
  }
  if (!exifItems.size) return false;
  const iloc = inner.find((x) => x.type === 'iloc') ?? fail();
  const v = b[iloc.start]!;
  let p = iloc.start + 4;
  const sizes = b.readUInt16BE(p);
  p += 2;
  const offSize = sizes >> 12;
  const lenSize = (sizes >> 8) & 0xf;
  const baseSize = (sizes >> 4) & 0xf;
  const idxSize = v === 1 || v === 2 ? sizes & 0xf : 0;
  const read = (n: number) => {
    if (p + n > iloc.end) fail();
    const x =
      n === 0
        ? 0
        : n === 4
          ? b.readUInt32BE(p)
          : n === 8
            ? Number(b.readBigUInt64BE(p))
            : n === 2
              ? b.readUInt16BE(p)
              : fail();
    p += n;
    return x;
  };
  const count = v < 2 ? read(2) : read(4);
  let found = false;
  for (let i = 0; i < count; i++) {
    const id = v < 2 ? read(2) : read(4);
    const method = v === 1 || v === 2 ? read(2) & 0xf : 0;
    read(2); // data reference index
    const base = read(baseSize);
    const extents = read(2);
    const parts: Buffer[] = [];
    for (let k = 0; k < extents; k++) {
      if (idxSize) read(idxSize);
      const at = base + read(offSize);
      const len = read(lenSize);
      if (exifItems.has(id)) {
        if (method !== 0 || at + len > b.length) fail(); // in idat or elsewhere: not in place
        parts.push(b.subarray(at, at + len));
      }
    }
    if (!exifItems.has(id)) continue;
    if (parts.length !== 1) fail();
    const item = parts[0]!;
    if (item.length < 4) fail();
    const headerAt = 4 + item.readUInt32BE(0);
    if (headerAt > item.length) fail();
    found = exifBlock(item.subarray(headerAt)) || found;
  }
  return found;
}

/** The image format by its first bytes; null when it is none of those that hold positions here. */
export function imageKind(b: Buffer): 'jpeg' | 'png' | 'webp' | 'heif' | 'gif' | null {
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'jpeg';
  if (b.length >= 8 && b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])))
    return 'png';
  if (b.length >= 12 && b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP') return 'webp';
  if (b.length >= 12 && b.toString('latin1', 4, 8) === 'ftyp') return 'heif';
  if (b.length >= 6 && /^GIF8[79]a$/.test(b.toString('latin1', 0, 6))) return 'gif';
  return null;
}

/** The image without its positions; the original is never changed (a copy is made only when something is removed). */
export function stripPositions(original: Buffer): Stripped {
  const kind = imageKind(original);
  if (!kind) return { kind: 'UNREADABLE' };
  let b = Buffer.from(original);
  try {
    let found = false;
    if (kind === 'jpeg') {
      // only the first picture goes out: a second one (MPF) or the video of a motion photo behind it may hold positions
      const first = jpeg(b);
      found = first.found;
      if (first.end < b.length) {
        b = b.subarray(0, first.end);
        found = true;
      }
    } else if (kind === 'png') found = png(b);
    else if (kind === 'webp') found = webp(b);
    else if (kind === 'heif') found = heif(b);
    found = blankXmp(b) || found;
    return found ? { kind: 'STRIPPED', body: b } : { kind: 'NONE' };
  } catch (e) {
    if (e instanceof Unreadable || e instanceof RangeError) return { kind: 'UNREADABLE' };
    throw e;
  }
}
