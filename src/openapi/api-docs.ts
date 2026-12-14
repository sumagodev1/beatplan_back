import { applyDecorators } from '@nestjs/common';
import { ApiBody, ApiDefaultResponse, ApiOkResponse } from '@nestjs/swagger';

const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });

/** Documents the standard success envelope around a contract schema (+ the standard error envelope). */
export function ApiEnvelope(dataSchema: string, opts?: { paginated?: boolean }) {
  return applyDecorators(
    ApiOkResponse({
      schema: {
        type: 'object',
        required: ['success', 'data', 'meta'],
        properties: {
          success: { type: 'boolean', enum: [true] },
          data: ref(dataSchema),
          meta: ref('ResponseMeta'),
          ...(opts?.paginated ? { pagination: ref('Pagination') } : {}),
        },
      },
    }),
    ApiDefaultResponse({ description: 'Standard error envelope', schema: ref('ErrorEnvelope') }),
  );
}

export const ApiZodBody = (schema: string) => ApiBody({ schema: ref(schema) });
