import { z } from 'zod';

export const HealthResponse = z
  .object({ status: z.literal('ok'), uptimeSeconds: z.number(), version: z.string() })
  .meta({ id: 'HealthResponse' });
export const ReadinessResponse = z
  .object({
    status: z.literal('ready'),
    checks: z.record(z.string(), z.enum(['up', 'down'])),
    /** Age of the oldest open write transaction on the database server at the last check; null = not measured */
    oldestWriteTransactionSeconds: z.number().int().nullable().optional(),
  })
  .meta({ id: 'ReadinessResponse' });
