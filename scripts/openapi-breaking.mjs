#!/usr/bin/env node
/**
 * OpenAPI breaking-change check (Phase 9 audit S6): compares docs/openapi.json with the same file at a git ref
 * (default: the previous phase tag) and fails on changes that break an existing client:
 *   - a path or an operation (method) removed
 *   - a component schema removed
 *   - a property removed from a component schema
 *   - a property of a REQUEST schema (reachable from a requestBody / parameter) made required, or a new required one
 *   - an enum value removed from a schema
 *   - a request parameter that became required, or a new required parameter
 * Deliberate breaks are listed in docs/openapi-breaking-allow.json ({ "<ref>": ["<finding>", …] }) with a reason in
 * docs/DECISIONS_LOG.md.
 *
 *   node scripts/openapi-breaking.mjs [ref=phase-08]
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';

const ref = process.argv[2] ?? 'phase-08';
const cur = JSON.parse(readFileSync(process.env.OPENAPI_FILE ?? 'docs/openapi.json', 'utf8'));
let base;
try {
  base = JSON.parse(
    execFileSync('git', ['show', `${ref}:docs/openapi.json`], { encoding: 'utf8', maxBuffer: 64 << 20 }),
  );
} catch (e) {
  console.error(`[openapi-breaking] cannot read docs/openapi.json at ${ref}: ${e.message}`);
  process.exit(2);
}
const allowFile = 'docs/openapi-breaking-allow.json';
const allow = new Set(existsSync(allowFile) ? (JSON.parse(readFileSync(allowFile, 'utf8'))[ref] ?? []) : []);

const METHODS = ['get', 'put', 'post', 'patch', 'delete', 'head', 'options'];
const schemas = (doc) => doc.components?.schemas ?? {};
const refName = (r) => (typeof r === 'string' ? r.replace('#/components/schemas/', '') : null);

/** Names of component schemas reachable from request bodies / parameters of `doc`. */
function requestSchemas(doc) {
  const out = new Set();
  const walk = (node) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) return node.forEach(walk);
    const n = refName(node.$ref);
    if (n && !out.has(n)) {
      out.add(n);
      walk(schemas(doc)[n]);
    }
    for (const v of Object.values(node)) walk(v);
  };
  for (const item of Object.values(doc.paths ?? {}))
    for (const m of METHODS) {
      const op = item[m];
      if (!op) continue;
      walk(op.requestBody);
      walk(op.parameters);
    }
  return out;
}

/** Every object node of a schema with a path label (properties / items / allOf / anyOf / oneOf). */
function* objects(node, at) {
  if (!node || typeof node !== 'object') return;
  yield [at, node];
  for (const [k, v] of Object.entries(node.properties ?? {})) yield* objects(v, `${at}.${k}`);
  if (node.items) yield* objects(node.items, `${at}[]`);
  for (const key of ['allOf', 'anyOf', 'oneOf'])
    for (const [i, v] of (node[key] ?? []).entries()) yield* objects(v, `${at}.${key}${i}`);
  if (node.additionalProperties && typeof node.additionalProperties === 'object')
    yield* objects(node.additionalProperties, `${at}{}`);
}

const findings = [];
const add = (f) => findings.push(f);

// paths / operations / parameters
for (const [p, item] of Object.entries(base.paths ?? {})) {
  const now = cur.paths?.[p];
  if (!now) {
    add(`path removed: ${p}`);
    continue;
  }
  for (const m of METHODS) {
    if (!item[m]) continue;
    if (!now[m]) {
      add(`operation removed: ${m.toUpperCase()} ${p}`);
      continue;
    }
    const before = new Map((item[m].parameters ?? []).map((x) => [`${x.in}:${x.name}`, x]));
    for (const x of now[m].parameters ?? []) {
      const was = before.get(`${x.in}:${x.name}`);
      if (x.required && x.in !== 'path' && !was?.required)
        add(`parameter now required: ${m.toUpperCase()} ${p} ${x.in}:${x.name}`);
    }
  }
}

// component schemas
const reqNow = requestSchemas(cur);
for (const [name, was] of Object.entries(schemas(base))) {
  const now = schemas(cur)[name];
  if (!now) {
    add(`schema removed: ${name}`);
    continue;
  }
  const nowNodes = new Map([...objects(now, name)]);
  for (const [at, node] of objects(was, name)) {
    const n = nowNodes.get(at);
    if (!n) continue;
    for (const k of Object.keys(node.properties ?? {}))
      if (!(n.properties && k in n.properties)) add(`property removed: ${at}.${k}`);
    if (Array.isArray(node.enum) && Array.isArray(n.enum))
      for (const v of node.enum) if (!n.enum.includes(v)) add(`enum value removed: ${at} = ${JSON.stringify(v)}`);
    if (reqNow.has(name)) {
      const before = new Set(node.required ?? []);
      for (const k of n.required ?? []) if (!before.has(k)) add(`request property now required: ${at}.${k}`);
    }
  }
}

const breaking = findings.filter((f) => !allow.has(f));
const allowed = findings.length - breaking.length;
if (breaking.length) {
  console.error(`[openapi-breaking] ${breaking.length} breaking change(s) vs ${ref}:`);
  for (const f of breaking) console.error(`  - ${f}`);
  console.error(`Fix them, or list deliberate ones in ${allowFile} under "${ref}" (with a DECISIONS_LOG entry).`);
  process.exit(1);
}
console.log(`[openapi-breaking] OK vs ${ref} (${allowed} allowed finding(s))`);
