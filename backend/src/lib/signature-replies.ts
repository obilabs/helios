/**
 * Replies the signature routers share (templates, assignments, deployment and
 * campaigns under /api/v1/signatures), in core's shapes (lib/api-reply.ts).
 *
 *   401 unauthorized         the session has no organization
 *   400 validation_failed    a field is missing or not allowed; `details.fields` names it
 *   403 forbidden            the record belongs to another organization
 *   400 invalid_id           a path id is not a UUID, so it cannot name a record
 *   404 not_found            no such template, assignment, campaign or status row
 *   409 (campaigns)          a change the campaign's state does not allow (lib/campaign-refusal.ts)
 *   500 internal_error       fixed text; never what the database or Google said
 *
 * A failure is logged with fixed text and the organization id only.
 */
import type { Request, Response } from 'express';
import { fail, isUuid } from './api-reply.js';
import type { CampaignRefusal } from './campaign-refusal.js';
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

/**
 * 400 `invalid_id` when a path id is not a UUID: such an id names no record,
 * and passed to Postgres it is a 500. Returns true when it answered.
 */
export function refuseBadId(res: Response, value: unknown, what: string): boolean {
  if (isUuid(value)) return false;
  fail(res, 400, 'invalid_id', `Invalid ${what} ID`);
  return true;
}

/** A refused campaign change: its 4xx and code, the field named for a validation refusal. */
export const campaignRefused = (res: Response, refusal: CampaignRefusal): Response =>
  refusal.field ? invalid(res, refusal.field, refusal.message) : fail(res, refusal.status, refusal.code, refusal.message);
