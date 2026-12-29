import { appendFileSync } from 'node:fs';
import type { INestApplication } from '@nestjs/common';
import { z } from 'zod';
import { withoutYearRange } from '../../src/common/date-range.js';
import { buildOpenApiDocument } from '../../src/openapi/document.js';

/**
 * Test-only response contract check (no production cost): every JSON success answer of the test app is validated
 * against the Zod schema its route documents (ApiEnvelope → `data` = component schema, or an array of it). Routes
 * without a documented component schema are not checked.
 *
 * CONTRACT_CHECK = fail (default) | list | off. `fail`: Harness.close() throws with the mismatches of the suite;
 * `list`: mismatches are appended (JSON lines) to CONTRACT_CHECK_OUT (or only kept in memory). CONTRACT_CHECK_STATS:
 * file that gets one line per checked / undocumented answer (coverage).
 */
export type ContractMismatch = { route: string; status: number; schema: string; issues: string[] };

type Expected = { schema: z.ZodType; id: string; paginated: boolean };
type Ref = { $ref?: string; type?: string; items?: { $ref?: string }; allOf?: { $ref?: string }[]; nullable?: boolean };

/** Routes whose answers may not have a field the contract does not name either (Phase 11). */
const STRICT = /^\w+ \/api\/v1\/(reports|kpis|admin\/kpi-definitions|insights|dashboards)(\/|$)/;
/** Fields of an answer its schema does not know (Zod leaves them out of what it returns). */
export function unknownFields(sent: unknown, known: unknown, path = ''): string[] {
  if (sent === null || known === null || typeof sent !== 'object' || typeof known !== 'object') return [];
  return Object.entries(sent).flatMap(([k, v]) => {
    const at = path ? `${path}.${k}` : k;
    return k in known ? unknownFields(v, (known as Record<string, unknown>)[k], at) : [at];
  });
}

const mode = () => (process.env.CONTRACT_CHECK ?? 'fail') as 'fail' | 'list' | 'off';
const idOf = (r?: string) => r?.replace('#/components/schemas/', '');

/** Route key (`GET /api/v1/admin/plans/:id`) → documented data schema. */
function expectations(app: INestApplication): Map<string, Expected> {
  const doc = buildOpenApiDocument(app);
  const ids = (z.globalRegistry as unknown as { _idmap: Map<string, z.ZodType> })._idmap;
  const out = new Map<string, Expected>();
  for (const [path, ops] of Object.entries(doc.paths)) {
    for (const [method, op] of Object.entries(ops as Record<string, { responses?: Record<string, unknown> }>)) {
      const ok = op.responses?.['200'] as
        { content?: Record<string, { schema?: { properties?: Record<string, Ref> } }> } | undefined;
      const props = ok?.content?.['application/json']?.schema?.properties;
      const data = props?.data;
      if (!data) continue;
      const array = data.type === 'array';
      const id = idOf(array ? data.items?.$ref : (data.$ref ?? data.allOf?.[0]?.$ref));
      const base = id ? ids.get(id) : undefined;
      if (!id || !base) continue;
      out.set(`${method.toUpperCase()} ${path.replace(/\{([^}]+)\}/g, ':$1')}`, {
        schema: array ? z.array(base) : data.nullable ? base.nullable() : base,
        id: array ? `${id}[]` : id,
        paginated: !!props?.pagination,
      });
    }
  }
  return out;
}

type Req = { method: string; route?: { path?: string }; baseUrl?: string };
type Res = { statusCode: number; json: (body: unknown) => unknown };

/** Installs the check on the (not yet initialised) test app; call `ready(app)` after `app.init()`. */
export function installContractCheck(app: INestApplication) {
  const found: ContractMismatch[] = [];
  let expected: Map<string, Expected> | null = null;
  if (mode() === 'off') return { ready: () => undefined, mismatches: () => found };
  app.use((req: Req, res: Res, next: () => void) => {
    const json = res.json.bind(res);
    res.json = (body: unknown) => {
      try {
        check(req, res.statusCode, body);
      } catch {
        // the check never breaks an answer
      }
      return json(body);
    };
    next();
  });
  const check = (req: Req, status: number, body: unknown) => {
    if (!expected || status < 200 || status >= 300 || !req.route?.path) return;
    const b = body as { success?: boolean; data?: unknown; pagination?: unknown };
    if (!b || b.success !== true) return;
    const route = `${req.method} ${(req.baseUrl ?? '') + req.route.path}`;
    const e = expected.get(route);
    if (process.env.CONTRACT_CHECK_STATS)
      appendFileSync(process.env.CONTRACT_CHECK_STATS, `${e ? 'checked' : 'undocumented'} ${route}\n`);
    if (!e) return;
    const issues: string[] = [];
    // the year range is an input rule: an answer may hold a stored value from before it
    const sent = JSON.parse(JSON.stringify(b.data)) as unknown;
    const r = withoutYearRange(() => e.schema.safeParse(sent));
    if (!r.success)
      issues.push(...r.error.issues.slice(0, 5).map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`));
    else if (STRICT.test(route))
      issues.push(
        ...unknownFields(sent, r.data)
          .slice(0, 5)
          .map((f) => `${f}: not in the contract`),
      );
    if (e.paginated && !b.pagination) issues.push('pagination: missing');
    if (!issues.length) return;
    const m = { route, status, schema: e.id, issues };
    found.push(m);
    if (process.env.CONTRACT_CHECK_OUT) appendFileSync(process.env.CONTRACT_CHECK_OUT, JSON.stringify(m) + '\n');
  };
  return {
    ready: (a: INestApplication) => {
      expected = expectations(a);
    },
    mismatches: () => found,
  };
}

/** Harness.close(): in `fail` mode a suite whose answers broke their contract fails here. */
export function assertContracts(found: ContractMismatch[]) {
  if (mode() !== 'fail' || !found.length) return;
  const seen = new Map<string, ContractMismatch>();
  for (const m of found) seen.set(`${m.route} ${m.issues.join('|')}`, m);
  throw new Error(
    `Responses broke their documented contract (test/support/contract-check.ts):\n${[...seen.values()]
      .map((m) => `  ${m.route} → ${m.schema}: ${m.issues.join('; ')}`)
      .join('\n')}`,
  );
}
