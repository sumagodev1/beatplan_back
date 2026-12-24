import { createHash, randomUUID } from 'node:crypto';
import type { Tx } from '../../prisma/prisma.service.js';
import { AppError } from '../errors/app-error.js';

export type ClientRequestKind = 'TASK_COMMENT' | 'PROFILE_CONFIRM';

/**
 * The id a client gave to what it sends (table client_requests): unlike an Idempotency-Key it is remembered for good.
 * True = new, the caller writes `recordId` in this transaction. False = this was saved before: the caller changes
 * nothing, also when the record was deleted since. Two at the same moment: the second one waits for the first.
 */
export async function claimClientRequest(
  tx: Tx,
  o: {
    tenantId: string;
    userId: string;
    kind: ClientRequestKind;
    clientId: string;
    recordId: string;
    /** What was sent, in a fixed order: the same id with something else is a mistake of the client */
    content: readonly unknown[];
  },
): Promise<boolean> {
  const { tenantId, userId, kind, clientId, recordId } = o;
  const contentHash = createHash('sha256').update(JSON.stringify(o.content)).digest('hex');
  const { count } = await tx.clientRequest.createMany({
    data: [{ id: randomUUID(), tenantId, userId, kind, clientId, recordId, contentHash }],
    skipDuplicates: true,
  });
  if (count) return true;
  const first = await tx.clientRequest.findUniqueOrThrow({
    where: { tenantId_userId_kind_clientId: { tenantId, userId, kind, clientId } },
  });
  if (first.contentHash !== contentHash)
    throw new AppError('CONFLICT', 'This clientId was already used for something else', { reason: 'CLIENT_ID_USED' });
  return false;
}
