/** Every `$ref` of the published document must resolve inside it (clients' `gen:api` / openapi-typescript fail otherwise). */
export function unresolvedRefs(doc: unknown): string[] {
  const bad = new Set<string>();
  const resolve = (ref: string) => {
    if (!ref.startsWith('#/')) return false;
    let cur: unknown = doc;
    for (const raw of ref.slice(2).split('/')) {
      const key = raw.replace(/~1/g, '/').replace(/~0/g, '~');
      if (!cur || typeof cur !== 'object' || !(key in cur)) return false;
      cur = (cur as Record<string, unknown>)[key];
    }
    return true;
  };
  const walk = (n: unknown) => {
    if (Array.isArray(n)) return n.forEach(walk);
    if (!n || typeof n !== 'object') return;
    for (const [k, v] of Object.entries(n as Record<string, unknown>)) {
      if (k === '$ref' && typeof v === 'string') {
        if (!resolve(v)) bad.add(v);
      } else walk(v);
    }
  };
  walk(doc);
  return [...bad].sort();
}
