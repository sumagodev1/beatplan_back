import { z } from 'zod';

/**
 * P11-C51: what is still on the phone, numbers only (no titles, no customers). Optional: an app that does not send it is
 * "not known", never 0. Counted: queued operations the server has not accepted, those the person still has to decide
 * about after a refusal included; files until the server has confirmed them. In a push: without the operations of that
 * same push. NOT counted: half-filled drafts, which were never queued, so 0 does not mean that nothing is left on the
 * phone. Values that make no sense are ignored; they never stop a heartbeat or a push.
 */
export const UnsentWork = z
  .object({
    operations: z.number().int().min(0).max(1_000_000),
    files: z.number().int().min(0).max(1_000_000),
    /** when the oldest of them was made (phone's clock) */
    oldestAt: z.iso.datetime({ offset: true }).nullable(),
  })
  .meta({ id: 'UnsentWork' });
export type UnsentWork = z.infer<typeof UnsentWork>;
