/**
 * Request fields are snake_case. A route whose fields had other names before
 * refuses the old ones with 400 and names the new one: an ignored field would
 * look saved and not be.
 *
 *   const refuseOldNames = refuseRetiredNames({ isActive: 'is_active' });
 *
 * Put it after the permission check (so a refusal says nothing to someone who
 * may not call the route) and before validation (so the answer is "renamed",
 * not "missing"). It reads the top level of the body and of the query string.
 */
import type { NextFunction, Request, Response } from 'express';
import { badRequest } from './api-reply.js';

/** The first key of `retired` present in `source` (a body or a query), or null. */
export function retiredName(source: unknown, retired: Readonly<Record<string, string>>): string | null {
  if (!source || typeof source !== 'object' || Array.isArray(source)) return null;
  const obj = source as Record<string, unknown>;
  return Object.keys(retired).find((name) => obj[name] !== undefined) ?? null;
}

/** Middleware: 400 when the body or the query uses an old name (old name -> new name). */
export function refuseRetiredNames(retired: Readonly<Record<string, string>>) {
  return (req: Request, res: Response, next: NextFunction): void => {
    const name = retiredName(req.body, retired) ?? retiredName(req.query, retired);
    if (name === null) {
      next();
      return;
    }
    badRequest(res, `${name} is no longer accepted; use ${retired[name]}.`);
  };
}
