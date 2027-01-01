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
import { crc32 } from 'node:zlib';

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
 * (`<?xpacket`, `…:xmpmeta`, `<rdf:RDF`). Every property that names a place gets its value blanked: a name with `gps`,
 * `latitude`, `longitude` or `location` in it, `lat` / `lng` / `lon`, or a prefix `gps…` / `geo…`
 * (exif:GPSLatitude, drone-dji:GpsLatitude, gps:latitude, geo:lat, Iptc4xmpExt:LocationShown). For an element, its
 * attributes (rdf:value="…", in either quotes) and everything inside it; for an attribute, its value. Such a name in a
 * text or a value is no property. Every search is bounded, so the time grows with the length of the file only. A packet
 * that is not UTF-8 (UTF-16 or UTF-32), larger than `XMP_MAX`, without its end, or with a place whose value can't be
 * found makes the image UNREADABLE.
 */
const XMP_MAX = 2 * 1024 * 1024;
/** How far a name is looked for around a match, and a value after it */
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
/** Where a name of a place may be (lower case); the whole name is then decided by `placeName` */
const PLACE_PART = /gps|lat|lon|lng|geo|location/g;

/** Does this qualified XMP name (lower case, `prefix:local`) hold a place? */
export function placeName(name: string): boolean {
  const c = name.lastIndexOf(':');
  if (c <= 0) return false;
  const prefix = name.slice(0, c);
  const local = name.slice(c + 1);
  if (prefix === 'xmlns' || prefix === 'xml') return false;
  if (/^(gps|geo)/.test(prefix)) return true;
  return /gps|latitude|longitude|location|^geo|^(lat|lng|lon|long)$/.test(local);
}

/** The packets of the file: [start, end) in bytes; merged where they overlap. */
function xmpPackets(lower: string): [number, number][] {
  for (const m of encodedMarks) if (lower.includes(m)) fail(); // XMP in UTF-16 / UTF-32: not read here
  const found: [number, number][] = [];
  for (const [start, end] of XMP_MARKS) {
    let from = 0;
    for (;;) {
      let at = lower.indexOf(start, from);
      if (at < 0) break;
      const stop = lower.indexOf(end, at + start.length);
      if (stop < 0 || stop - at > XMP_MAX) fail();
      // `xmpmeta` is found inside its tag: the packet starts at the tag
      if (start[0] !== '<') {
        const lt = lower.lastIndexOf('<', at);
        if (lt >= 0 && at - lt <= NAME_MAX) at = lt;
      }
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

/** Values of the places in the XMP packets become spaces of the same length. */
function blankXmp(b: Buffer): boolean {
  const s = b.toString('latin1');
  const lower = s.toLowerCase();
  let found = false;
  const blank = (from: number, to: number) => {
    if (!s.slice(from, to).trim()) return;
    found = true;
    b.fill(0x20, from, to);
  };
  /** The end ('>') of the tag whose inside starts at `from`, past quoted values; at most VALUE_MAX on */
  const tagEnd = (from: number, end: number): number => {
    let q: string | null = null;
    for (let i = from; i < end && i - from <= VALUE_MAX; i++) {
      const c = lower[i];
      if (q) {
        if (c === q) q = null;
      } else if (c === '"' || c === "'") q = c;
      else if (c === '>') return i;
    }
    return fail();
  };
  /** The first `c` in [from, to), -1 when there is none: never searches past `to` */
  const find = (c: string, from: number, to: number): number => {
    for (let i = from; i < to; i++) if (lower[i] === c) return i;
    return -1;
  };
  /** Every attribute value inside a tag [from, to) blanked: `name = "…"` or `name='…'` */
  const blankAttrs = (from: number, to: number) => {
    let p = from;
    for (;;) {
      const eq = find('=', p, to);
      if (eq < 0) return;
      let v = eq + 1;
      while (v < to && isSpace(lower[v])) v++;
      const quote = lower[v] === '"' || lower[v] === "'" ? lower[v]! : fail();
      const v1 = find(quote, v + 1, to);
      if (v1 < 0) fail();
      blank(v + 1, v1);
      p = v1 + 1;
    }
  };
  for (const [start, end] of xmpPackets(lower)) {
    // a comment or a CDATA section can hide a quote or a tag from the reading below: not read here
    const packet = lower.slice(start, end);
    if (packet.includes('<!--') || packet.includes('<![cdata[')) fail();
    // a packet must be UTF-8 to be read here
    try {
      new TextDecoder('utf-8', { fatal: true }).decode(b.subarray(start, end));
    } catch {
      fail();
    }
    // where the reading is: in a text, in a tag (and where it began), or in a quoted value of a tag
    let state = 'text' as 'text' | 'tag' | '"' | "'";
    let tagStart = -1;
    let cur = start;
    const advance = (to: number) => {
      for (; cur < to; cur++) {
        const c = lower[cur];
        if (state === 'text') {
          if (c === '<') {
            state = 'tag';
            tagStart = cur;
          }
        } else if (state === 'tag') {
          if (c === '"' || c === "'") state = c;
          else if (c === '>') state = 'text';
        } else if (c === state) state = 'tag';
      }
    };
    let at = start;
    for (;;) {
      PLACE_PART.lastIndex = at;
      const m = PLACE_PART.exec(lower);
      if (!m || m.index >= end) break;
      const g = m.index;
      // the whole name around the match, at most NAME_MAX back and forth
      let n0 = g;
      while (n0 > start && g - n0 < NAME_MAX && (isName(lower[n0 - 1]) || lower[n0 - 1] === ':')) n0--;
      let n1 = g + m[0].length;
      while (n1 < end && n1 - g < NAME_MAX && (isName(lower[n1]) || lower[n1] === ':')) n1++;
      at = n1;
      advance(n0);
      // a name in a text or in a value is no property; nor is a closing tag
      if (state !== 'tag') continue;
      const name = lower.slice(n0, n1);
      if (!placeName(name)) continue;
      if (lower[n0 - 1] === '/' && n0 - 2 === tagStart) continue;
      if (n0 - 1 === tagStart) {
        // element: <prefix:name attributes…>inside</prefix:name>; the inside may be a structure (rdf:Seq …)
        const close = tagEnd(n1, end);
        blankAttrs(n1, close);
        if (lower[close - 1] === '/') {
          at = close + 1;
          continue;
        }
        let endTag = lower.slice(close, Math.min(end, close + VALUE_MAX + name.length + 2)).indexOf(`</${name}`);
        if (endTag < 0) fail();
        endTag += close;
        // every text between the tags, and the values of the attributes of the tags inside
        let t = close + 1;
        while (t < endTag) {
          const lt = find('<', t, endTag);
          const stop = lt < 0 ? endTag : lt;
          blank(t, stop);
          if (stop === endTag) break;
          const gt = tagEnd(stop + 1, endTag);
          blankAttrs(stop + 1, gt);
          t = gt + 1;
        }
        at = endTag;
        continue;
      }
      // attribute: name = "value"
      let p = n1;
      while (p < end && p - n1 < 32 && isSpace(lower[p])) p++;
      if (lower[p] !== '=') fail(); // a place that is neither an attribute nor an element: not read here
      p++;
      while (p < end && p - n1 < 64 && isSpace(lower[p])) p++;
      const quote = lower[p] === '"' || lower[p] === "'" ? lower[p]! : fail();
      const v1 = find(quote, p + 1, Math.min(end, p + 1 + VALUE_MAX));
      if (v1 < 0) fail();
      blank(p + 1, v1);
      at = v1 + 1;
    }
  }
  return found;
}

/** Signs of data appended to a picture (MP4 boxes, other images, metadata): a JPEG without its end marker that holds one is not read */
const APPENDED = [
  'ftyp',
  'moov',
  'mdat',
  'udta',
  '\u00a9xyz',
  'Exif\0\0',
  'xmpmeta',
  'RIFF',
  '\x89PNG',
  '\xff\xd8\xff',
];

/** Marker of an extended XMP segment (APP1): the long part of a packet, split over several segments */
const XMP_EXTENSION = 'http://ns.adobe.com/xmp/extension/\0';

/**
 * The EXIF GPS blocks of the first picture emptied; returns what was found, where the first picture ends (the file's end
 * when its end marker is missing after the picture data) and the extended XMP segments, which the copy leaves out.
 */
function jpeg(b: Buffer): { found: boolean; end: number; drop: [number, number][] } {
  let found = false;
  const drop: [number, number][] = [];
  let off = 2;
  for (;;) {
    if (off + 2 > b.length) fail();
    if (b[off] !== 0xff) fail();
    const marker = b[off + 1]!;
    if (marker === 0xd9) return { found, end: off + 2, drop };
    // a start of image inside the first picture: another file appended to one without its end marker
    if (marker === 0xd8) fail();
    if (marker === 0xff) {
      off += 1; // fill byte
      continue;
    }
    if (off + 4 > b.length) fail();
    const len = b.readUInt16BE(off + 2);
    if (len < 2 || off + 2 + len > b.length) fail();
    if (marker === 0xe1 && b.toString('latin1', off + 4, off + 10) === 'Exif\0\0')
      found = emptyGpsIfd(b.subarray(off + 10, off + 2 + len)) || found;
    if (marker === 0xe1 && b.toString('latin1', off + 4, off + 4 + XMP_EXTENSION.length) === XMP_EXTENSION)
      drop.push([off, off + 2 + len]);
    off += 2 + len;
    if (marker === 0xda) {
      // entropy-coded data up to the next marker; the end of the file is the end of a picture without its end marker
      const next = scanEnd(b, off);
      if (next < 0) {
        // the file ends in the picture data: a picture without its end marker, unless something else was appended
        // there (a video, another image, metadata), which can't be told from the picture data for sure
        const tail = b.toString('latin1', off);
        if (APPENDED.some((m) => tail.includes(m))) fail();
        return { found, end: b.length, drop };
      }
      off = next;
    }
  }
}

/** The next marker after entropy-coded data (0xFF followed by neither 0x00, a fill byte nor a restart marker); -1: none */
function scanEnd(b: Buffer, from: number): number {
  let i = from;
  for (;;) {
    i = b.indexOf(0xff, i);
    if (i < 0 || i + 1 >= b.length) return -1;
    const next = b[i + 1]!;
    if (next === 0x00 || next === 0xff || (next >= 0xd0 && next <= 0xd7)) i += next === 0xff ? 1 : 2;
    else return i;
  }
}

/** PNG: the EXIF GPS block emptied; returns what was found and where IEND ends (the copy ends there). */
function png(b: Buffer): { found: boolean; end: number } {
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
    if (type === 'IEND') return { found, end: off + 12 + len };
    off += 12 + len;
  }
  return fail();
}

/** PNG: the check sum of every chunk that was changed, written again (crc32 of type and data). */
function pngChecksums(b: Buffer, original: Buffer) {
  let off = 8;
  while (off + 12 <= b.length) {
    const len = b.readUInt32BE(off);
    const crcAt = off + 8 + len;
    if (crcAt + 4 > b.length) fail();
    if (!b.subarray(off + 4, crcAt).equals(original.subarray(off + 4, crcAt)))
      b.writeUInt32BE(crc32(b.subarray(off + 4, crcAt)), crcAt);
    if (b.toString('latin1', off + 4, off + 8) === 'IEND') return;
    off += 12 + len;
  }
}

/** WebP: the EXIF GPS block emptied; the picture ends at its own length (RIFF size), the copy ends there. */
function webp(b: Buffer): { found: boolean; end: number } {
  let found = false;
  const total = 8 + b.readUInt32LE(4);
  if (total > b.length || total < 12) fail();
  let off = 12;
  while (off + 8 <= total) {
    const type = b.toString('latin1', off, off + 4);
    const len = b.readUInt32LE(off + 4);
    if (off + 8 + len > total) fail();
    if (type === 'EXIF') found = exifBlock(b.subarray(off + 8, off + 8 + len)) || found;
    off += 8 + len + (len & 1);
  }
  return { found, end: total };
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

/** Top-level boxes of a HEIF picture that are kept; every other one (the video of a motion photo, `mpvd` …) is zeroed */
const HEIF_KEPT: ReadonlySet<string> = new Set(['ftyp', 'meta', 'mdat', 'idat', 'free']);
/** Content zeroed, length kept; returns whether it held anything */
const zero = (b: Buffer, from: number, to: number): boolean => {
  const had = b.subarray(from, to).some((x) => x !== 0);
  b.fill(0, from, to);
  return had;
};

function heif(b: Buffer): boolean {
  const top = boxes(b, 0, b.length);
  let found = false;
  for (const x of top) if (!HEIF_KEPT.has(x.type)) found = zero(b, x.start, x.end) || found;
  const last = top.at(-1)?.end ?? 0;
  if (last < b.length) found = zero(b, last, b.length) || found; // a few bytes behind the last box
  const meta = top.find((x) => x.type === 'meta') ?? fail();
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
  if (!exifItems.size) return found;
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
    // only the first picture goes out: a second one (MPF), the video of a motion photo or other data behind the end of
    // the picture may hold positions
    const cut = (end: number) => {
      if (end < b.length) {
        b = b.subarray(0, end);
        found = true;
      }
    };
    if (kind === 'jpeg') {
      const first = jpeg(b);
      found = first.found;
      if (first.drop.length) {
        // extended XMP left out of the copy: its packet is split over segments and can't be read in place
        const keep: Buffer[] = [];
        let from = 0;
        for (const [s0, s1] of first.drop) {
          keep.push(b.subarray(from, s0));
          from = s1;
        }
        keep.push(b.subarray(from, first.end));
        b = Buffer.concat(keep);
        found = true;
      } else cut(first.end);
    } else if (kind === 'png') {
      const r = png(b);
      found = r.found;
      cut(r.end);
    } else if (kind === 'webp') {
      const r = webp(b);
      found = r.found;
      cut(r.end);
    } else if (kind === 'heif') found = heif(b);
    found = blankXmp(b) || found;
    if (found && kind === 'png') pngChecksums(b, original);
    return found ? { kind: 'STRIPPED', body: b } : { kind: 'NONE' };
  } catch (e) {
    if (e instanceof Unreadable || e instanceof RangeError) return { kind: 'UNREADABLE' };
    throw e;
  }
}
