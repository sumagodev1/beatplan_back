import { z } from 'zod';

export const HealthResponse = z
  .object({ status: z.literal('ok'), uptimeSeconds: z.number(), version: z.string() })
  .meta({ id: 'HealthResponse' });
export const ReadinessResponse = z
  .object({ status: z.literal('ready'), checks: z.record(z.string(), z.enum(['up', 'down'])) })
  .meta({ id: 'ReadinessResponse' });
