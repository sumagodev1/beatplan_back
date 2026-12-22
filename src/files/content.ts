/**
 * Content checks of an uploaded object (PHASE9_CONTRACT §1): MIME by magic bytes (the declared type is never trusted)
 * and the EXIF capture time / GPS of JPEG photos (TIFF IFD0 → Exif IFD DateTimeOriginal, GPS IFD). Pure functions.
 */

/** Detected content type, or null when the bytes match none of the known signatures. */
export function sniffMime(b: Buffer): string | null {
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  if (b.length >= 8 && b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])))
    return 'image/png';
  if (b.length >= 12 && b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP')
    return 'image/webp';
  if (b.length >= 12 && b.toString('latin1', 4, 8) === 'ftyp') {
    const brand = b.toString('latin1', 8, 12);
    if (['heic', 'heix', 'hevc', 'mif1', 'msf1', 'heis'].includes(brand)) return 'image/heic';
  }
  if (b.length >= 5 && b.toString('latin1', 0, 5) === '%PDF-') return 'application/pdf';
  if (b.length >= 4 && b[0] === 0x50 && b[1] === 0x4b && b[2] === 0x03 && b[3] === 0x04)
    return 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
  // Text: no NUL byte and valid UTF-8 in the first 8 KB
  const head = b.subarray(0, 8192);
  if (head.length && !head.includes(0)) {
    try {
      new TextDecoder('utf-8', { fatal: true }).decode(head.length < b.length ? trimUtf8(head) : head);
      return 'text/plain';
    } catch {
      return null;
    }
  }
  return null;
}

/** Drops a multi-byte sequence cut at the end of a prefix (so a valid file is not mistaken for invalid UTF-8). */
function trimUtf8(b: Buffer): Buffer {
  let end = b.length;
  for (let i = 1; i <= 3 && end - i >= 0; i++) {
    const c = b[end - i]!;
    if ((c & 0xc0) === 0x80) continue;
    if (c >= 0xc0) end -= i;
    break;
  }
  return b.subarray(0, end);
}

/** Does the detected type satisfy the declared one? (text/csv is plain text; xlsx is a zip container.) */
export function mimeMatches(declared: string, detected: string | null): boolean {
  if (!detected) return false;
  if (declared === detected) return true;
  if (detected === 'text/plain' && (declared === 'text/csv' || declared === 'text/plain')) return true;
  return false;
}

export type ExifInfo = { takenAt: string | null; lat: number | null; lng: number | null };

/**
 * EXIF of a JPEG: DateTimeOriginal (local camera time "YYYY:MM:DD HH:MM:SS", returned as "YYYY-MM-DDTHH:MM:SS" without
 * an offset) and the GPS position in decimal degrees. null when the file has no EXIF block.
 */
export function readJpegExif(b: Buffer): ExifInfo | null {
  if (!(b[0] === 0xff && b[1] === 0xd8)) return null;
  let off = 2;
  while (off + 4 <= b.length) {
    if (b[off] !== 0xff) return null;
    const marker = b[off + 1]!;
    const len = b.readUInt16BE(off + 2);
    if (marker === 0xe1 && b.toString('latin1', off + 4, off + 10) === 'Exif\0\0') {
      return parseTiff(b.subarray(off + 10, off + 2 + len));
    }
    if (marker === 0xda || marker === 0xd9) return null; // start of scan / end of image
    off += 2 + len;
  }
  return null;
}

function parseTiff(t: Buffer): ExifInfo | null {
  if (t.length < 8) return null;
  const le = t.toString('latin1', 0, 2) === 'II';
  if (!le && t.toString('latin1', 0, 2) !== 'MM') return null;
  const u16 = (o: number) => (le ? t.readUInt16LE(o) : t.readUInt16BE(o));
  const u32 = (o: number) => (le ? t.readUInt32LE(o) : t.readUInt32BE(o));
  type Entry = { tag: number; type: number; count: number; valueOff: number };
  const ifd = (o: number): Map<number, Entry> => {
    const m = new Map<number, Entry>();
    if (o <= 0 || o + 2 > t.length) return m;
    const n = u16(o);
    for (let i = 0; i < n; i++) {
      const e = o + 2 + i * 12;
      if (e + 12 > t.length) break;
      m.set(u16(e), { tag: u16(e), type: u16(e + 2), count: u32(e + 4), valueOff: e + 8 });
    }
    return m;
  };
  const ascii = (e: Entry | undefined) => {
    if (!e || e.type !== 2) return null;
    const at = e.count > 4 ? u32(e.valueOff) : e.valueOff;
    if (at + e.count > t.length) return null;
    return t.toString('latin1', at, at + e.count).replace(/\0+$/, '');
  };
  const rationals = (e: Entry | undefined): number[] | null => {
    if (!e || e.type !== 5) return null;
    const at = u32(e.valueOff);
    if (at + e.count * 8 > t.length) return null;
    const out: number[] = [];
    for (let i = 0; i < e.count; i++) {
      const den = u32(at + i * 8 + 4);
      out.push(den ? u32(at + i * 8) / den : 0);
    }
    return out;
  };
  const ifd0 = ifd(u32(4));
  const exifPtr = ifd0.get(0x8769);
  const gpsPtr = ifd0.get(0x8825);
  const exif = exifPtr ? ifd(u32(exifPtr.valueOff)) : new Map<number, Entry>();
  const raw = ascii(exif.get(0x9003)) ?? ascii(ifd0.get(0x0132));
  const takenAt =
    raw && /^\d{4}:\d{2}:\d{2} \d{2}:\d{2}:\d{2}$/.test(raw)
      ? `${raw.slice(0, 4)}-${raw.slice(5, 7)}-${raw.slice(8, 10)}T${raw.slice(11)}`
      : null;
  let lat: number | null = null;
  let lng: number | null = null;
  if (gpsPtr) {
    const g = ifd(u32(gpsPtr.valueOff));
    const dms = (v: number[] | null) => (v && v.length >= 3 ? v[0]! + v[1]! / 60 + v[2]! / 3600 : null);
    const ref = (e: Entry | undefined) => (e && e.type === 2 ? t.toString('latin1', e.valueOff, e.valueOff + 1) : '');
    const la = dms(rationals(g.get(2)));
    const lo = dms(rationals(g.get(4)));
    if (la !== null && lo !== null) {
      lat = ref(g.get(1)) === 'S' ? -la : la;
      lng = ref(g.get(3)) === 'W' ? -lo : lo;
    }
  }
  return { takenAt, lat, lng };
}

/**
 * Epoch ms of an EXIF local time "YYYY-MM-DDTHH:MM:SS" read in the time zone `tz` (camera clocks have no offset; the
 * organization's zone is the best guess for a field photo).
 */
export function exifLocalToEpoch(local: string, tz: string): number {
  const asUtc = Date.parse(`${local}Z`);
  const f = new Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }).formatToParts(new Date(asUtc));
  const p = Object.fromEntries(f.map((x) => [x.type, x.value]));
  const shown = Date.parse(`${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}:${p.second}Z`);
  return asUtc - (shown - asUtc);
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
type FieldLike = { key: string; type: string; fields?: FieldLike[] };

/**
 * File ids (UUID values) of photo / file / signature fields in form values, repeats included (PHASE9_CONTRACT §1:
 * form file fields take real file ids). Non-UUID values (older clients' local paths, data-URL signatures) are ignored.
 */
export function fileIdsInValues(fields: readonly FieldLike[], values: unknown): string[] {
  const out: string[] = [];
  if (!values || typeof values !== 'object') return out;
  const v = values as Record<string, unknown>;
  for (const f of fields) {
    const x = v[f.key];
    if (f.type === 'photo' || f.type === 'file' || f.type === 'signature') {
      for (const s of Array.isArray(x) ? x : [x]) if (typeof s === 'string' && UUID_RE.test(s)) out.push(s);
    } else if (f.type === 'repeat' && Array.isArray(x) && f.fields) {
      for (const row of x) out.push(...fileIdsInValues(f.fields, row));
    }
  }
  return [...new Set(out)];
}
