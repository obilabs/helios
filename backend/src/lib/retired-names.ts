/**
 * Request fields are snake_case. A route whose fields had other names before
 * refuses the old ones with 400 and names the new one: an ignored field would
 * look saved and not be.
 *
 *   const refuseOldNames = refuseRetiredNames({ isActive: 'is_active' });
 *
 * Put it after the permission check (so a refusal says nothing to someone who
 * may not call the route) and before validation (so the answer is "renamed",
 * not "missing"). It reads the top level of the body and of the query string;
 * for an object or a list inside the body, `retiredNamesCheck` in the handler.
 */
import type { NextFunction, Request, Response } from 'express';
import { badRequest } from './api-reply.js';

/** The first key of `retired` present in `source` (a body or a query), or null. */
export function retiredName(source: unknown, retired: Readonly<Record<string, string>>): string | null {
  if (!source || typeof source !== 'object' || Array.isArray(source)) return null;
  const obj = source as Record<string, unknown>;
  return Object.keys(retired).find((name) => obj[name] !== undefined) ?? null;
}

/** What a refusal of an old name says. */
export const retiredNameMessage = (name: string, retired: Readonly<Record<string, string>>) => `${name} is no longer accepted; use ${retired[name]}.`;

/** Middleware: 400 when the body or the query uses an old name (old name -> new name). */
export function refuseRetiredNames(retired: Readonly<Record<string, string>>) {
  return (req: Request, res: Response, next: NextFunction): void => {
    const name = retiredName(req.body, retired) ?? retiredName(req.query, retired);
    if (name === null) {
      next();
      return;
    }
    badRequest(res, retiredNameMessage(name, retired));
  };
}

/**
 * The same for an object inside the body, or a list of them. The check sends
 * the 400 and returns true when one uses an old name:
 *
 *   const refusedOldOption = retiredNamesCheck({ isCorrect: 'is_correct' });
 *   if (refusedOldOption(res, req.body.options)) return;
 */
export function retiredNamesCheck(retired: Readonly<Record<string, string>>) {
  return (res: Response, source: unknown): boolean => {
    for (const item of Array.isArray(source) ? source : [source]) {
      const name = retiredName(item, retired);
      if (name !== null) {
        badRequest(res, retiredNameMessage(name, retired));
        return true;
      }
    }
    return false;
  };
}

/** The same for a field that kept its name while one of its values got a new one. A value sent more than once (`?sort_by=a&sort_by=b`) is looked at in full. */
export function retiredValueCheck(retired: Readonly<Record<string, string>>) {
  return (res: Response, value: unknown): boolean => {
    const values: unknown[] = value && typeof value === 'object' ? Object.values(value) : [value];
    const name = Object.keys(retired).find((old) => values.includes(old));
    if (name === undefined) return false;
    badRequest(res, retiredNameMessage(name, retired));
    return true;
  };
}

/** The old names of the fields that creating and changing a person both take. */
export const RETIRED_PERSON_FIELDS = {
  firstName: 'first_name',
  lastName: 'last_name',
  organizationalUnit: 'organizational_unit',
  employeeId: 'employee_id',
  startDate: 'start_date',
  endDate: 'end_date',
  workPhoneExtension: 'work_phone_extension',
  preferredLanguage: 'preferred_language',
  googleWorkspaceId: 'google_workspace_id',
  microsoft365Id: 'microsoft_365_id',
  githubUsername: 'github_username',
  slackUserId: 'slack_user_id',
  jumpcloudUserId: 'jumpcloud_user_id',
  associateId: 'associate_id',
} as const;
