import { applyDecorators } from '@nestjs/common';
import { ApiBody, ApiDefaultResponse, ApiOkResponse, ApiQuery } from '@nestjs/swagger';
import { z } from 'zod';

const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });

/** Documents the standard success envelope around a contract schema (+ the standard error envelope). */
export function ApiEnvelope(dataSchema: string, opts?: { paginated?: boolean; array?: boolean }) {
  return applyDecorators(
    ApiOkResponse({
      schema: {
        type: 'object',
        required: ['success', 'data', 'meta'],
        properties: {
          success: { type: 'boolean', enum: [true] },
          data: opts?.array ? { type: 'array', items: ref(dataSchema) } : ref(dataSchema),
          meta: ref('ResponseMeta'),
          ...(opts?.paginated ? { pagination: ref('Pagination') } : {}),
        },
      },
    }),
    ApiDefaultResponse({ description: 'Standard error envelope', schema: ref('ErrorEnvelope') }),
  );
}

export const ApiZodBody = (schema: string) => ApiBody({ schema: ref(schema) });

/**
 * Documents every query parameter of a Zod object (name, type, enum, bounds) — the list filters are part of the
 * contract (§11.8), not only `page` / `pageSize`.
 */
export function ApiZodQuery(schema: z.ZodObject) {
  const js = z.toJSONSchema(schema, { target: 'openapi-3.0', io: 'input', unrepresentable: 'any' }) as {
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
