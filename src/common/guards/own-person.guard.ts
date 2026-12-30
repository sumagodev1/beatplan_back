import { applyDecorators, type CanActivate, type ExecutionContext, Injectable, UseGuards } from '@nestjs/common';
import { z } from 'zod';
import { RequestContext } from '../context/request-context.js';
import { AppError } from '../errors/app-error.js';
import { logger } from '../logging/logger.js';
import { httpRequest } from './guard-utils.js';

/**
 * P11-C82: work that waited on a phone names its person (`forUserId`). Two people can use one phone within seconds; work
 * of the first must not be stored as the second's. The field is only compared, never used as the person. A guard and
 * not the handler: nothing may happen before it, not even the stored answer of an Idempotency-Key.
 */
@Injectable()
export class OwnPersonGuard implements CanActivate {
  canActivate(ctx: ExecutionContext): boolean {
    const req = httpRequest(ctx);
    const claimed = (req.body as { forUserId?: unknown } | null | undefined)?.forUserId;
    // left out: an older app. Not an id: the validation of the route answers it
    const id = z.uuid().safeParse(claimed);
    const userId = RequestContext.get()?.userId;
    if (!id.success || id.data.toLowerCase() === userId) return true;
    logger.warn({ path: req.path, forUserId: id.data }, 'work of another person refused');
    throw new AppError('PERSON_MISMATCH', 'This work belongs to another person. Nothing was stored.');
  }
}

/** Refuses the whole request when its `forUserId` is not the signed-in person. */
export const ForOwnPerson = () => applyDecorators(UseGuards(OwnPersonGuard));
