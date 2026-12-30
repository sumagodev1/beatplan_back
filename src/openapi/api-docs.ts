import { applyDecorators } from '@nestjs/common';
import { ApiBody, ApiDefaultResponse, ApiOkResponse, ApiQuery } from '@nestjs/swagger';
import { z } from 'zod';

const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });

/** Documents the standard success envelope around a contract schema (+ the standard error envelope). */
export function ApiEnvelope(
  dataSchema: string,
  opts?: {
    paginated?: boolean;
    array?: boolean;
    /** data may be null (e.g. "none yet") */ nullable?: boolean;
    /** another shape data may have */ or?: string;
  },
) {
  return applyDecorators(
    ApiOkResponse({
      schema: {
        type: 'object',
        required: ['success', 'data', 'meta'],
        properties: {
          success: { type: 'boolean', enum: [true] },
          data: opts?.array
            ? { type: 'array', items: ref(dataSchema) }
            : opts?.nullable
              ? { allOf: [ref(dataSchema)], nullable: true }
              : opts?.or
                ? { anyOf: [ref(dataSchema), ref(opts.or)] }
                : ref(dataSchema),
          meta: ref('ResponseMeta'),
          ...(opts?.paginated ? { pagination: ref('Pagination') } : {}),
        },
      },
    }),
    ApiDefaultResponse({ description: 'Standard error envelope', schema: ref('ErrorEnvelope') }),
  );
}

export const ApiZodBody = (schema: string) => ApiBody({ schema: ref(schema) });
/** A body that is one of several schemas (told apart by a field the route reads first) */
export const ApiZodBodyOneOf = (...schemas: string[]) => ApiBody({ schema: { oneOf: schemas.map(ref) } });

/**
 * Documents every query parameter of a Zod object (name, type, enum, bounds) — the list filters are part of the
 * contract (§11.8), not only `page` / `pageSize`.
 */
export function ApiZodQuery(schema: z.ZodObject) {
  const js = componentRefs(z.toJSONSchema(schema, { target: 'openapi-3.0', io: 'input', unrepresentable: 'any' })) as {
    properties?: Record<string, Record<string, unknown>>;
    required?: string[];
  };
  return applyDecorators(
    ...Object.entries(js.properties ?? {}).map(([name, s]) =>
      ApiQuery({
        name,
        required: js.required?.includes(name) ?? false,
        schema: s as never,
        ...(typeof s.description === 'string' ? { description: s.description } : {}),
      }),
    ),
  );
}

/**
 * A query parameter that uses a registered schema (`.meta({ id })`, e.g. NotifyChannel) comes out of zod as
 * `#/definitions/<id>` with a local `definitions` block, which does not resolve inside an OpenAPI parameter. Every
 * registered id is also a component (document.ts), so the reference is rewritten to `#/components/schemas/<id>`.
 */
export function componentRefs(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(componentRefs);
  if (!node || typeof node !== 'object') return node;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
    if (k === 'definitions' || k === '$defs') continue;
    if (k === '$ref' && typeof v === 'string')
      out[k] = v.replace(/^#\/(definitions|\$defs)\//, '#/components/schemas/');
    else out[k] = componentRefs(v);
  }
  return out;
}
