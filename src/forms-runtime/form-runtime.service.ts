import { createHash } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { Ajv2020, type ValidateFunction } from 'ajv/dist/2020.js';
import { AppError } from '../common/errors/app-error.js';
import {
  checkSchema,
  clean,
  type EngineContext,
  type Field,
  type FieldError,
  type FormSchema,
  migrate,
  type SchemaIssue,
  toJsonSchema,
  validate,
} from '../form-engine/index.js';
import type { Tx } from '../prisma/prisma.service.js';

/** Core objects a lookup may point at besides organization entities. */
export const CORE_LOOKUP_TARGETS = new Set(['customer', 'user']);
const MAX_AJV_CACHE = 500;

export type PrepareOptions = {
  /** Values of `$ctx` for expressions (user, record state, …) */
  data?: Record<string, unknown>;
  /** Organization calendar day (YYYY-MM-DD); default = today in the tenant timezone */
  today?: string;
};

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
  private readonly compiled = new Map<string, ValidateFunction>();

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

  /** Engine context for the tenant: today (tenant timezone) + allowed master codes of every master source. */
  async context(tx: Tx, tenantId: string, schema: FormSchema, opts: PrepareOptions = {}): Promise<EngineContext> {
    const refs = referencesOf(schema);
    const codes = new Map<string, string[]>();
    if (refs.masters.size) {
      const rows = await tx.masterValue.findMany({
        where: { deletedAt: null, active: true, list: { key: { in: [...refs.masters] }, deletedAt: null } },
        select: { code: true, list: { select: { key: true } } },
      });
      for (const k of refs.masters) codes.set(k, []);
      for (const r of rows) codes.get(r.list.key)?.push(r.code);
    }
    let today = opts.today;
    if (!today) {
      const t = await tx.tenant.findUnique({ where: { id: tenantId }, select: { timezone: true } });
      today = dayIn(t?.timezone ?? 'Asia/Kolkata');
    }
    return {
      today,
      data: opts.data ?? {},
      optionsFor: (source) => (source.startsWith('master:') ? codes.get(source.slice(7)) : undefined),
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
    const ctx = await this.context(tx, tenantId, schema, opts);
    const cleaned = clean(schema, values, ctx);
    const errors: FieldError[] = validate(schema, cleaned, ctx);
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
    if (!errors.length) errors.push(...(await this.checkLookups(tx, schema, cleaned)));
    if (errors.length) throw validationFailed('Some values are not valid', errors);
    return cleaned;
  }

  private compile(schema: FormSchema): ValidateFunction {
    const js = toJsonSchema(schema);
    const key = createHash('sha256').update(JSON.stringify(js)).digest('hex');
    let fn = this.compiled.get(key);
    if (!fn) {
      if (this.compiled.size >= MAX_AJV_CACHE) this.compiled.delete(this.compiled.keys().next().value as string);
      fn = this.ajv.compile(js);
      this.compiled.set(key, fn);
    }
    return fn;
  }

  /** Lookup values (top level and repeat rows) must name live rows of the tenant (RLS already confines the query). */
  private async checkLookups(tx: Tx, schema: FormSchema, values: Record<string, unknown>): Promise<FieldError[]> {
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
      const have = new Set(found.map((f) => f.id));
      for (const id of w.ids) {
        if (have.has(id)) continue;
        for (const path of w.paths.get(id) ?? []) errors.push({ path, code: 'OPTION', params: { lookup: target } });
      }
    }
    return errors;
  }
}
