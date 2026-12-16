/**
 * Linear, non-validating XML tokenizer shared by the XLSX and KML readers (security review 2026-12-16, H2 / H3: the
 * former regex readers were quadratic on unclosed tags). One left-to-right pass with indexOf; every byte is visited a
 * constant number of times. Nesting is checked with a stack (every close tag must match the open one, nothing may be
 * left open), so unbalanced input is refused instead of being rescanned. DOCTYPE / ENTITY declarations are refused
 * (no DTD processing, no entity expansion); only the five predefined entities and character references are decoded.
 */
export class XmlScanError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'XmlScanError';
  }
}

export type XmlHandlers = {
  /** Open (or self-closing) element; `name` is the local name (namespace prefix stripped). */
  open?(name: string, attrs: string, selfClosing: boolean, depth: number): void;
  close?(name: string, depth: number): void;
  /** Raw (still entity-encoded) character data; CDATA sections arrive decoded with `cdata = true`. */
  text?(raw: string, cdata: boolean): void;
};

const localName = (qname: string) => {
  const i = qname.indexOf(':');
  return i < 0 ? qname : qname.slice(i + 1);
};

const isNameEnd = (c: number) => c === 32 || c === 9 || c === 10 || c === 13 || c === 47 /* / */ || c === 62; /* > */

/** Index of the `>` closing a tag starting at `from`, skipping quoted attribute values; -1 when none. */
function tagEnd(xml: string, from: number): number {
  let q = 0;
  for (let i = from; i < xml.length; i++) {
    const c = xml.charCodeAt(i);
    if (q) {
      if (c === q) q = 0;
    } else if (c === 34 || c === 39) q = c;
    else if (c === 62) return i;
  }
  return -1;
}

export function scanXml(xml: string, h: XmlHandlers, opts: { maxDepth?: number } = {}): void {
  const maxDepth = opts.maxDepth ?? 256;
  const stack: string[] = [];
  let i = 0;
  const n = xml.length;
  while (i < n) {
    const lt = xml.indexOf('<', i);
    if (lt < 0) {
      if (h.text && i < n) h.text(xml.slice(i), false);
      break;
    }
    if (lt > i && h.text) h.text(xml.slice(i, lt), false);
    const c1 = xml.charCodeAt(lt + 1);
    if (c1 === 33 /* ! */) {
      if (xml.startsWith('<!--', lt)) {
        const e = xml.indexOf('-->', lt + 4);
        if (e < 0) throw new XmlScanError('Unterminated comment');
        i = e + 3;
      } else if (xml.startsWith('<![CDATA[', lt)) {
        const e = xml.indexOf(']]>', lt + 9);
        if (e < 0) throw new XmlScanError('Unterminated CDATA section');
        if (h.text) h.text(xml.slice(lt + 9, e), true);
        i = e + 3;
      } else throw new XmlScanError('DOCTYPE / ENTITY declarations are not accepted');
      continue;
    }
    if (c1 === 63 /* ? */) {
      const e = xml.indexOf('?>', lt + 2);
      if (e < 0) throw new XmlScanError('Unterminated processing instruction');
      i = e + 2;
      continue;
    }
    const end = tagEnd(xml, lt + 1);
    if (end < 0) throw new XmlScanError('Unterminated tag');
    if (c1 === 47 /* / */) {
      const name = localName(xml.slice(lt + 2, end).trim());
      const open = stack.pop();
      if (open !== name) throw new XmlScanError(`Mismatched closing tag </${name}>`);
      h.close?.(name, stack.length);
      i = end + 1;
      continue;
    }
    let j = lt + 1;
    while (j < end && !isNameEnd(xml.charCodeAt(j))) j++;
    const name = localName(xml.slice(lt + 1, j));
    if (!name) throw new XmlScanError('Empty tag name');
    const selfClosing = xml.charCodeAt(end - 1) === 47;
    const attrs = xml.slice(j, selfClosing ? end - 1 : end);
    h.open?.(name, attrs, selfClosing, stack.length);
    if (selfClosing) h.close?.(name, stack.length);
    else {
      stack.push(name);
      if (stack.length > maxDepth) throw new XmlScanError('The document is nested too deeply');
    }
    i = end + 1;
  }
  if (stack.length) throw new XmlScanError(`Unclosed element <${stack[stack.length - 1]}>`);
}

/** Value of attribute `name` (qualified name compared exactly, e.g. "r:id") in a raw attribute string; linear. */
export function attrOf(attrs: string, name: string): string | null {
  let i = 0;
  const n = attrs.length;
  while (i < n) {
    while (i < n && /\s/.test(attrs[i]!)) i++;
    const eq = attrs.indexOf('=', i);
    if (eq < 0) return null;
    const key = attrs.slice(i, eq).trim();
    let k = eq + 1;
    while (k < n && /\s/.test(attrs[k]!)) k++;
    const q = attrs[k];
    if (q !== '"' && q !== "'") return null;
    const close = attrs.indexOf(q, k + 1);
    if (close < 0) return null;
    if (key === name) return xmlDecode(attrs.slice(k + 1, close));
    i = close + 1;
  }
  return null;
}

const ENTITY: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
/** The five predefined entities + numeric character references (no DTD entities). */
export function xmlDecode(s: string): string {
  if (s.indexOf('&') < 0) return s;
  return s.replace(/&(#x[0-9a-fA-F]{1,8}|#\d{1,9}|amp|lt|gt|quot|apos);/g, (_m, e: string) => {
    const cp = e.startsWith('#x') ? parseInt(e.slice(2), 16) : e.startsWith('#') ? Number(e.slice(1)) : -1;
    if (cp < 0) return ENTITY[e] ?? '';
    return cp <= 0x10ffff ? String.fromCodePoint(cp) : '';
  });
}
