import type { NextFunction, Request, Response } from 'express';
import { fail, isUuid } from './api-reply.js';

/**
 * The person in the path is named by their Helios id: anything else answers
 * 400 `invalid_id`. Put it after the permission and the target rule, which
 * answers for an address, or another id, of someone the caller may not act on.
 */
export function heliosIdOnly(req: Request, res: Response, next: NextFunction): void {
  if (isUuid(req.params['person_id'])) return next();
  fail(res, 400, 'invalid_id', 'Name the person by their Helios id, not by an address or another id.');
}
