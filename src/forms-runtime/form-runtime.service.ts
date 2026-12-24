import { inYearRange, yearRange } from '../common/date-range.js';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { Injectable } from '@nestjs/common';
import { Ajv2020, type ValidateFunction } from 'ajv/dist/2020.js';
import { AppError } from '../common/errors/app-error.js';
import { RequestContext } from '../common/context/request-context.js';
import {
  buildContextData,
  checkSchema,
  clean,
  defaults,
  type EngineContext,
  evaluate,
  type Field,
  type FieldError,
  type FormSchema,
  migrate,
  readOnlyViolations,
  type SchemaIssue,
  toJsonSchema,
  validate,
} from '../form-engine/index.js';
import type { Tx } from '../prisma/prisma.service.js';

/** Core objects a lookup may point at besides organization entities. */
export const CORE_LOOKUP_TARGETS = new Set(['customer', 'user']);
const MAX_AJV_CACHE = 500;
const MAX_RE2_CACHE = 1000;

type Re2Ctor = new (source: string) => { test(value: string): boolean };
/** RE2 (linear-time, native): field patterns never backtrack on the server (H1). */
const RE2 = createRequire(import.meta.url)('re2') as Re2Ctor;

/**
 * Who is filling the form (lookup targets must be visible to them, contract §11.8): returns the ids of `ids` that the
 * caller may see. Absent = system context (existence in the tenant only).
 */
export type LookupVisibility = (tx: Tx, target: string, ids: string[]) => Promise<Set<string>>;

export type PrepareOptions = {
  /** Values of `$ctx` for expressions — build them with exprContext() */
  data?: Record<string, unknown>;
  /** Organization calendar day (YYYY-MM-DD); default = today in the tenant timezone */
  today?: string;
  /** Lookup targets the caller may see (records / customers / users in their scope) */
  lookups?: LookupVisibility;
  /**
   * Server-side read-only check: `changes` = what the client sent (create: its values; update: its patch), `stored` =
   * the values before (create: omit → the schema defaults), `locked` = keys the server locks (key → reason).
   */
  readOnly?: {
    changes: Record<string, unknown>;
    stored?: Record<string, unknown>;
    locked?: ReadonlyMap<string, string>;
  };
  /** Stored values (update): a master code deactivated since stays valid for the field that already holds it */
  previous?: Record<string, unknown>;
  /** A context built once with context() (bulk: CSV import) — `data` / `today` / `previous` are then ignored */
  engine?: EngineContext;
};

/**
 * The ONE `$ctx` of every expression (form / entity conditions and calculations, workflow guards, approval rule
 * conditions — contract §11.8.1 / §11.9): `{ user: { id }, userId, state, entityKey, recordId, roles, channel }`
 * (engine `ExprContextData`; unknown parts null / []). `roles` (role keys held) and `channel` (WEB | MOBILE, from the
 * verified session) default to the CALLER's when `userId` is the signed-in person of this request; for anyone else
 * (approval rule test for another requester, system jobs) they are [] / null unless passed.
 */
export function exprContext(input: {
  userId: string;
  state?: string | null;
  entityKey?: string | null;
  recordId?: string | null;
  roles?: readonly string[];
  channel?: 'WEB' | 'MOBILE' | null;
}): Record<string, unknown> {
  const rc = RequestContext.get();
  const caller = !!rc?.userId && rc.userId === input.userId;
  return buildContextData({
    userId: input.userId,
    state: input.state ?? null,
    entityKey: input.entityKey ?? null,
    recordId: input.recordId ?? null,
    roles: [...(input.roles ?? (caller ? (rc?.roleKeys ?? []) : []))],
    channel: input.channel !== undefined ? input.channel : caller ? (rc?.channel ?? null) : null,
  });
}

/** `$ctx` of the signed-in caller of this request (no request user → the empty documented shape). */
export function callerContext(): Record<string, unknown> {
  const userId = RequestContext.get()?.userId;
  return userId ? exprContext({ userId }) : buildContextData({});
}

/**
 * Update semantics (§11.9, P6-B8): a top-level field that is hidden for this caller BOTH on the stored values and on
 * the new values (e.g. `$ctx.roles` / `$ctx.channel` hide it, or it was already hidden) keeps its stored value — what
 * the caller cannot see they can neither change nor erase (a value they sent for it is ignored, as before). A field
 * the caller's own change hides (visible before, hidden now) is still dropped, like every hidden field.
 */
export function keepUnseen(
  schema: FormSchema,
  cleaned: Record<string, unknown>,
  values: Record<string, unknown>,
  previous: Record<string, unknown>,
  ctx: EngineContext,
): Record<string, unknown> {
  const candidates = schema.fields.filter(
    (f) =>
      f.type !== 'section' &&
      f.type !== 'calculated' &&
      !(f.key in cleaned) &&
      Object.prototype.hasOwnProperty.call(previous, f.key) &&
      previous[f.key] !== null &&
      previous[f.key] !== undefined,
  );
  if (!candidates.length) return cleaned;
  const before = evaluate(schema, previous, ctx).visible;
  const now = evaluate(schema, values, ctx).visible;
  const out = { ...cleaned };
  for (const f of candidates) if (before[f.key] === false && now[f.key] === false) out[f.key] = previous[f.key];
  return out;
}

/** Organization day (tenant timezone; tenants.timezone is NOT NULL with a default). */
export async function tenantToday(tx: Tx, tenantId?: string): Promise<string> {
  const [t] = tenantId
    ? await tx.$queryRaw<{ tz: string }[]>`SELECT timezone AS tz FROM tenants WHERE id = ${tenantId}::uuid`
    : await tx.$queryRaw<{ tz: string }[]>`
        SELECT timezone AS tz FROM tenants WHERE id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid`;
  return dayIn(t?.tz ?? 'UTC');
}

/** Calendar day of `tz` (IANA) for `at`. */
export function dayIn(tz: string, at = new Date()): string {
  try {
    return new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(
      at,
    );
  } catch {
    return at.toISOString().slice(0, 10);
  }
}

function walk(fields: readonly Field[], fn: (f: Field) => void): void {
  for (const f of fields) {
    fn(f);
    if (f.fields) walk(f.fields, fn);
  }
}

/** Option sources (`master:<key>`) and lookup targets a schema refers to. */
export function referencesOf(schema: FormSchema): { masters: Set<string>; entities: Set<string> } {
  const masters = new Set<string>();
  const entities = new Set<string>();
  walk(schema.fields, (f) => {
    if (typeof f.options === 'string' && f.options.startsWith('master:')) masters.add(f.options.slice(7));
    if (f.lookup?.master) masters.add(f.lookup.master);
    if (f.lookup?.entity) entities.add(f.lookup.entity);
  });
  return { masters, entities };
}

const validationFailed = (message: string, details: unknown) => new AppError('VALIDATION_FAILED', message, details);

/**
 * Server side of the shared form engine (PHASE6_CONTRACT §3): save-time schema checks, and submit-time
 * clean → engine validation (visibility, required, bounds, options from the organization's masters, cross-field rules)
 * → AJV on the cleaned values (JSON Schema compiled from the published schema, cached by schema hash) → lookup targets
 * exist in the tenant. Entities, forms and custom fields all go through here.
 */
@Injectable()
export class FormRuntimeService {
  private readonly ajv = new Ajv2020({ strict: false, allErrors: true });
  private readonly compiled = new Map<string, { fn: ValidateFunction; schema: Record<string, unknown> }>();
  private readonly patterns = new Map<string, { test(value: string): boolean } | null>();

  /** Linear-time pattern engine handed to the shared engine (null = RE2 refuses the pattern → PATTERN). */
  readonly regex = (anchored: string): { test(value: string): boolean } | null => {
    let re = this.patterns.get(anchored);
    if (re === undefined) {
      try {
        re = new RE2(anchored);
      } catch {
        re = null;
      }
      if (this.patterns.size >= MAX_RE2_CACHE) this.patterns.delete(this.patterns.keys().next().value as string);
      this.patterns.set(anchored, re);
    }
    return re;
  };

  /**
   * Pattern issues of a stored schema (startup re-check of published schemas): the engine's UNSAFE_PATTERN /
   * INVALID_PATTERN checks plus RE2.
   */
  patternIssues(input: unknown): SchemaIssue[] {
    let schema: FormSchema;
    try {
      schema = migrate(input);
    } catch {
      return [];
    }
    const engine = checkSchema(schema).filter((i) => i.code === 'UNSAFE_PATTERN' || i.code === 'INVALID_PATTERN');
    return engine.length ? engine : this.re2Issues(schema);
  }

  /** Server-only pattern check at save time: every pattern must compile in RE2 (no back-references / look-arounds). */
  private re2Issues(schema: FormSchema): SchemaIssue[] {
    const issues: SchemaIssue[] = [];
    const visit = (fields: readonly Field[], base: string) =>
      fields.forEach((f, i) => {
        if (typeof f.regex === 'string' && !this.regex(`^(?:${f.regex})$`))
          issues.push({ path: `${base}.${i}.regex`, code: 'UNSAFE_PATTERN' });
        if (f.fields) visit(f.fields, `${base}.${i}.fields`);
      });
    visit(schema.fields, 'fields');
    return issues;
  }

  /**
   * Normalizes (migrates older versions) and checks a schema at save time. Unknown master lists / entities are issues
   * too (MASTER_NOT_FOUND / ENTITY_NOT_FOUND). Throws 400 VALIDATION_FAILED details = issues[] (path prefixed).
   */
  async checkOrThrow(tx: Tx, input: unknown, pathPrefix = 'schema'): Promise<FormSchema> {
    let schema: FormSchema;
    try {
      schema = migrate(input);
    } catch {
      throw validationFailed('Unsupported form schema version', [
        { path: `${pathPrefix}.schemaVersion`, code: 'UNSUPPORTED_VERSION' },
      ]);
    }
    const issues: SchemaIssue[] = checkSchema(schema);
    if (!issues.length) issues.push(...this.re2Issues(schema));
    if (!issues.length) {
      const refs = referencesOf(schema);
      if (refs.masters.size) {
        const found = await tx.masterList.findMany({
          where: { key: { in: [...refs.masters] }, deletedAt: null },
          select: { key: true },
        });
        const have = new Set(found.map((f) => f.key));
        for (const m of refs.masters)
          if (!have.has(m)) issues.push({ path: 'fields', code: 'MASTER_NOT_FOUND', params: { list: m } });
      }
      const entityRefs = [...refs.entities].filter((e) => !CORE_LOOKUP_TARGETS.has(e));
      if (entityRefs.length) {
        const found = await tx.dynamicEntity.findMany({ where: { key: { in: entityRefs } }, select: { key: true } });
        const have = new Set(found.map((f) => f.key));
        for (const e of entityRefs)
          if (!have.has(e)) issues.push({ path: 'fields', code: 'ENTITY_NOT_FOUND', params: { entity: e } });
      }
    }
    if (issues.length) {
      throw validationFailed(
        'The form schema has errors',
        issues.map((i) => ({ ...i, path: i.path ? `${pathPrefix}.${i.path}` : pathPrefix })),
      );
    }
    return schema;
  }

  /**
   * Engine context for the tenant: today (tenant timezone), allowed master codes of every master source (active ones;
   * with `previous`, also the inactive codes a field already holds — checked per field in prepare), RE2 patterns.
   */
  async context(tx: Tx, tenantId: string, schema: FormSchema, opts: PrepareOptions = {}): Promise<EngineContext> {
    const refs = referencesOf(schema);
    const codes = new Map<string, string[]>();
    if (refs.masters.size) {
      const kept = opts.previous ? previousMasterCodes(schema, opts.previous) : new Map<string, Set<string>>();
      const rows = await tx.masterValue.findMany({
        where: { deletedAt: null, list: { key: { in: [...refs.masters] }, deletedAt: null } },
        select: { code: true, active: true, list: { select: { key: true } } },
      });
      for (const k of refs.masters) codes.set(k, []);
      for (const r of rows) {
        if (r.active || kept.get(r.list.key)?.has(r.code)) codes.get(r.list.key)?.push(r.code);
      }
    }
    const today = opts.today ?? (await tenantToday(tx, tenantId));
    return {
      today,
      data: opts.data ?? callerContext(),
      optionsFor: (source) => (source.startsWith('master:') ? codes.get(source.slice(7)) : undefined),
      regex: this.regex,
    };
  }

  /**
   * Submit-time pipeline. Returns the cleaned values (what is stored) or throws 400 VALIDATION_FAILED with
   * `details = [{ path, code, params }]` (engine codes; AJV mismatches → TYPE; missing lookup targets → OPTION).
   */
  async prepare(
    tx: Tx,
    tenantId: string,
    schema: FormSchema,
    values: Record<string, unknown>,
    opts: PrepareOptions = {},
  ): Promise<Record<string, unknown>> {
    const ctx = opts.engine ?? (await this.context(tx, tenantId, schema, opts));
    const readOnly = opts.readOnly
      ? readOnlyViolations(
          schema,
          opts.readOnly.changes,
          opts.readOnly.stored ?? defaults(schema),
          ctx,
          opts.readOnly.locked,
        )
      : [];
    if (readOnly.length) throw validationFailed('Some values cannot be changed', readOnly);
    const cleaned = clean(schema, values, ctx);
    const errors: FieldError[] = validate(schema, cleaned, ctx);
    errors.push(...yearRangeErrors(schema.fields, cleaned, opts.previous ?? {}, ''));
    if (!errors.length && opts.previous)
      errors.push(...(await this.inactiveMasterErrors(tx, schema, cleaned, opts.previous)));
    if (!errors.length) {
      const check = this.compile(schema);
      if (!check(cleaned)) {
        for (const e of check.errors ?? []) {
          const path = e.instancePath.replace(/^\//, '').replace(/\//g, '.');
          const extra =
            e.keyword === 'additionalProperties'
              ? String((e.params as { additionalProperty?: string }).additionalProperty)
              : '';
          errors.push({
            path: extra ? (path ? `${path}.${extra}` : extra) : path,
            code: 'TYPE',
            params: { keyword: e.keyword },
          });
        }
      }
    }
    if (!errors.length) errors.push(...(await this.checkLookups(tx, schema, cleaned, opts.lookups)));
    if (errors.length) throw validationFailed('Some values are not valid', errors);
    return opts.previous ? keepUnseen(schema, cleaned, values, opts.previous, ctx) : cleaned;
  }

  /**
   * A deactivated master code stays valid only for the top-level field that already held it (M5): another field — or
   * the same field changed to it — is OPTION.
   */
  private async inactiveMasterErrors(
    tx: Tx,
    schema: FormSchema,
    values: Record<string, unknown>,
    previous: Record<string, unknown>,
  ): Promise<FieldError[]> {
    const kept = previousMasterCodes(schema, previous);
    if (!kept.size) return [];
    const inactive = await tx.masterValue.findMany({
      where: { deletedAt: null, active: false, list: { key: { in: [...kept.keys()] }, deletedAt: null } },
      select: { code: true, list: { select: { key: true } } },
    });
    const off = new Set(inactive.map((r) => `${r.list.key}\u0000${r.code}`));
    const errors: FieldError[] = [];
    for (const f of schema.fields) {
      const list = masterOf(f);
      if (!list) continue;
      const had = new Set(asCodes(previous[f.key]));
      for (const code of asCodes(values[f.key]))
        if (off.has(`${list}\u0000${code}`) && !had.has(code))
          errors.push({ path: f.key, code: 'OPTION', params: { value: code } });
    }
    return errors;
  }

  private compile(schema: FormSchema): ValidateFunction {
    const js = toJsonSchema(schema);
    const key = createHash('sha256').update(JSON.stringify(js)).digest('hex');
    let hit = this.compiled.get(key);
    if (!hit) {
      if (this.compiled.size >= MAX_AJV_CACHE) {
        // Evict the oldest compiled schema from AJV too (its internal cache otherwise grows forever, L7).
        const oldest = this.compiled.keys().next().value as string;
        this.ajv.removeSchema(this.compiled.get(oldest)!.schema);
        this.compiled.delete(oldest);
      }
      hit = { fn: this.ajv.compile(js), schema: js };
      this.compiled.set(key, hit);
    }
    return hit.fn;
  }

  /** Size of the AJV cache (tests). */
  get compiledCount(): number {
    return this.compiled.size;
  }

  /**
   * Lookup values (top level and repeat rows) must name live rows of the tenant (RLS already confines the query) that
   * the caller may see (`visible`, M1): a missing and an invisible target answer the same OPTION (no existence oracle).
   */
  private async checkLookups(
    tx: Tx,
    schema: FormSchema,
    values: Record<string, unknown>,
    visible?: LookupVisibility,
  ): Promise<FieldError[]> {
    const wanted = new Map<string, { ids: Set<string>; paths: Map<string, string[]> }>();
    const add = (target: string, id: string, path: string) => {
      const w = wanted.get(target) ?? { ids: new Set<string>(), paths: new Map<string, string[]>() };
      w.ids.add(id);
      w.paths.set(id, [...(w.paths.get(id) ?? []), path]);
      wanted.set(target, w);
    };
    const visit = (fields: readonly Field[], vals: Record<string, unknown>, base: string) => {
      for (const f of fields) {
        const v = vals[f.key];
        const path = base ? `${base}.${f.key}` : f.key;
        if (v === undefined) continue;
        if (f.type === 'repeat' && Array.isArray(v)) {
          v.forEach((row, i) => {
            if (row && typeof row === 'object') visit(f.fields ?? [], row as Record<string, unknown>, `${path}.${i}`);
          });
        } else if (f.type === 'lookup' && f.lookup?.entity) {
          for (const id of Array.isArray(v) ? v : [v]) if (typeof id === 'string') add(f.lookup.entity, id, path);
        }
      }
    };
    visit(schema.fields, values, '');
    const errors: FieldError[] = [];
    const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    for (const [target, w] of wanted) {
      const ids = [...w.ids].filter((id) => UUID.test(id));
      let found: { id: string }[] = [];
      if (ids.length) {
        if (target === 'customer') {
          found = await tx.customer.findMany({ where: { id: { in: ids }, deletedAt: null }, select: { id: true } });
        } else if (target === 'user') {
          found = await tx.user.findMany({ where: { id: { in: ids } }, select: { id: true } });
        } else {
          found = await tx.entityRecord.findMany({
            where: { id: { in: ids }, entityKey: target, deletedAt: null },
            select: { id: true },
          });
        }
      }
      let have = new Set(found.map((f) => f.id));
      if (visible && have.size) have = await visible(tx, target, [...have]);
      for (const id of w.ids) {
        if (have.has(id)) continue;
        for (const path of w.paths.get(id) ?? []) errors.push({ path, code: 'OPTION', params: { lookup: target } });
      }
    }
    return errors;
  }
}

/** Master list of a choice / lookup field (`master:<key>` options or lookup.master), else null. */
function masterOf(f: Field): string | null {
  if (typeof f.options === 'string' && f.options.startsWith('master:')) return f.options.slice(7);
  return f.lookup?.master ?? null;
}
const asCodes = (v: unknown): string[] =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : typeof v === 'string' ? [v] : [];

/** list key → codes the stored (top-level) values hold. */
function previousMasterCodes(schema: FormSchema, previous: Record<string, unknown>): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>();
  for (const f of schema.fields) {
    const list = masterOf(f);
    if (!list) continue;
    for (const c of asCodes(previous[f.key])) {
      const s = out.get(list) ?? new Set<string>();
      s.add(c);
      out.set(list, s);
    }
  }
  return out;
}

/**
 * Date / date-time answers whose year is outside the configured range (src/common/date-range.ts) — only where the answer
 * is new or changed: an old stored answer outside the range stays readable and the record stays editable in its other
 * fields. Engine codes MIN / MAX with the range's first / last day, so every client already words them.
 */
export function yearRangeErrors(
  fields: readonly Field[],
  values: Record<string, unknown>,
  previous: Record<string, unknown>,
  prefix: string,
): FieldError[] {
  const out: FieldError[] = [];
  for (const f of fields) {
    const v = values[f.key];
    const path = `${prefix}${f.key}`;
    if ((f.type === 'date' || f.type === 'datetime') && typeof v === 'string' && v !== previous[f.key]) {
      const m = /^(\d{4})-/.exec(v);
      if (!m || inYearRange(v)) continue;
      const r = yearRange();
      const low = Number(m[1]) < r.minYear;
      const limit = low ? `${String(r.minYear).padStart(4, '0')}-01-01` : `${String(r.maxYear).padStart(4, '0')}-12-31`;
      out.push({
        path,
        code: low ? 'MIN' : 'MAX',
        params: { kind: f.type, limit: f.type === 'date' ? limit : `${limit}T${low ? '00:00:00' : '23:59:59'}Z` },
      });
    } else if (f.type === 'repeat' && Array.isArray(v)) {
      const before = Array.isArray(previous[f.key]) ? (previous[f.key] as unknown[]) : [];
      v.forEach((row, i) => {
        if (!row || typeof row !== 'object') return;
        // a row's old answer: the same row id when rows carry one, else the row at the same place
        const rowId = (row as Record<string, unknown>).id;
        const old =
          (rowId !== undefined
            ? before.find((b) => !!b && typeof b === 'object' && (b as Record<string, unknown>).id === rowId)
            : before[i]) ?? {};
        out.push(
          ...yearRangeErrors(
            f.fields ?? [],
            row as Record<string, unknown>,
            old as Record<string, unknown>,
            `${path}.${i}.`,
          ),
        );
      });
    }
  }
  return out;
}
