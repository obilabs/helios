/**
 * Replies the signature routers share (templates, assignments, deployment and
 * campaigns under /api/v1/signatures), in core's shapes (lib/api-reply.ts).
 *
 *   401 unauthorized         the session has no organization
 *   400 validation_failed    a field is missing or not allowed; `details.fields` names it
 *   403 forbidden            the record belongs to another organization
 *   404 not_found            no such template, assignment, campaign or status row
 *   500 internal_error       fixed text; never what the database or Google said
 *
 * A failure is logged with fixed text and the organization id only.
 */
import type { Request, Response } from 'express';
import { fail } from './api-reply.js';
import { refuseSignedOut } from './refusals.js';

/** 401 `unauthorized`: the session carries no organization. */
export const noOrganization = (res: Response): Response => refuseSignedOut(res, 'Unauthorized');

/** 400 `validation_failed`: the rule as the message, the field in `details.fields` (never the value). */
export const invalid = (res: Response, field: string, message: string): Response =>
  fail(res, 400, 'validation_failed', message, { fields: [{ field, message }] });

/** 403 `forbidden`: the record is another organization's. */
export const otherOrganization = (res: Response): Response => fail(res, 403, 'forbidden', 'Access denied');

/** The organization of a failed call, for the log line (never the error). */
export const orgOf = (req: Request): { organizationId: string | undefined } => ({ organizationId: req.user?.organizationId });
