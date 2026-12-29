import { inflateSync } from 'node:zlib';

/**
 * Reads back what the PDF export wrote: pages, and the text of each in the order it was drawn. Enough for the files of
 * pdfkit; letters that are joined come back as the letters they were made from.
 */
export function readPdf(b: Buffer) {
  const raw = b.toString('latin1');
  const objects = new Map<string, { dict: string; body: Buffer }>();
  for (const m of raw.matchAll(/(\d+) 0 obj\n([\s\S]*?)\nendobj/g)) {
    const at = m[2]!.indexOf('\nstream\n');
    const dict = at < 0 ? m[2]! : m[2]!.slice(0, at);
    let body = Buffer.alloc(0);
    if (at >= 0) {
      const start = m.index + `${m[1]!} 0 obj\n`.length + at + '\nstream\n'.length;
      const part = b.subarray(start, start + Number(/\/Length (\d+)/.exec(dict)![1]));
      body = dict.includes('/FlateDecode') ? inflateSync(part) : Buffer.from(part);
    }
    objects.set(m[1]!, { dict, body });
  }
  const chars = new Map<string, string[]>();
  for (const { dict } of objects.values())
    for (const m of dict.matchAll(/\/(F\d+) (\d+) 0 R/g)) {
      const unicode = /\/ToUnicode (\d+) 0 R/.exec(objects.get(m[2]!)!.dict)![1]!;
      const map: string[] = [];
      for (const r of objects
        .get(unicode)!
        .body.toString('latin1')
        .matchAll(/<([0-9a-f]+)> <[0-9a-f]+> \[([^\]]*)\]/g))
        for (const [i, c] of [...r[2]!.matchAll(/<([0-9a-f ]*)>/g)].entries())
          map[parseInt(r[1]!, 16) + i] = Buffer.from(c[1]!.replaceAll(' ', ''), 'hex').swap16().toString('utf16le');
      chars.set(m[1]!, map);
    }
  /** Pieces of text with their place (x, y from the bottom of the page). */
  const textOf = (body: Buffer) => {
    const out: { x: number; y: number; size: number; font: string; text: string; glyphs: number }[] = [];
    for (const m of body.toString('latin1').matchAll(/BT\n([\s\S]*?)\nET|BT (.*?) ET/g)) {
      const block = m[1] ?? m[2]!;
      const [, font, size] = /\/(F\d+) ([\d.]+) Tf/.exec(block)!;
      const at = /1 0 0 1 ([-\d.]+) ([-\d.]+) Tm/.exec(block);
      const ids = [...block.matchAll(/<([0-9a-f]+)>/g)].flatMap((h) => h[1]!.match(/.{4}/g)!);
      const text = ids.map((g) => chars.get(font!)![parseInt(g, 16)] ?? '\ufffd').join('');
      out.push({ x: Number(at?.[1]), y: Number(at?.[2]), size: Number(size), font: font!, text, glyphs: ids.length });
    }
    return out;
  };
  const pages = [...objects.values()]
    .filter((o) => /\/Type \/Page\n/.test(o.dict))
    .map((o) => {
      const [, w, h] = /\/MediaBox \[0 0 ([\d.]+) ([\d.]+)\]/.exec(o.dict)!;
      const pieces = textOf(objects.get(/\/Contents (\d+) 0 R/.exec(o.dict)![1]!)!.body);
      return { width: Number(w), height: Number(h), pieces, text: pieces.map((p) => p.text).join('|') };
    });
  const form = [...objects.values()].find((o) => o.dict.includes('/Subtype /Form'));
  return { raw, pages, total: form ? textOf(form.body)[0]!.text : null, fonts: chars.size };
}
