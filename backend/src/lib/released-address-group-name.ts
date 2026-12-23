/**
 * The display name of the group an offboarding's "release the address" step
 * leaves on the old address. The offboarding template holds a pattern with the
 * same `{{name}}` placeholders as the auto-reply (see template-variables.ts);
 * the step fills it for the person being offboarded.
 */
import { MAX_GROUP_NAME_LENGTH } from '../config/group-scenarios.js';
import { fillTemplateVariables } from './template-variables.js';

export const DEFAULT_RELEASE_GROUP_NAME = '{{full_name}} (offboarded)';

/** Longest pattern a template may store (the column is varchar(100)). */
export const MAX_RELEASE_GROUP_NAME_PATTERN_LENGTH = 100;

/**
 * Characters Google's Admin help says not to use in a group name created by an
 * admin: "don't use the equal sign (=) or brackets (<,>)"
 * (knowledge.workspace.google.com/admin/groups/create-a-group-in-your-organization,
 * read 2026-12-22). The API reference names none, so Helios keeps them out.
 */
const REFUSED_NAME_CHARACTERS = /[=<>]/g;

export class ReleaseGroupNameError extends Error {}

/**
 * The pattern to store. Empty or missing means the default; anything that is
 * not text, or is longer than the column, is refused with a sentence an admin
 * can act on.
 */
export function releaseGroupNameForStorage(value: unknown): string {
  if (value === undefined || value === null) return DEFAULT_RELEASE_GROUP_NAME;
  if (typeof value !== 'string') throw new ReleaseGroupNameError('The group name must be text.');
  const trimmed = value.trim();
  if (!trimmed) return DEFAULT_RELEASE_GROUP_NAME;
  if (trimmed.length > MAX_RELEASE_GROUP_NAME_PATTERN_LENGTH) {
    throw new ReleaseGroupNameError(`The group name must be at most ${MAX_RELEASE_GROUP_NAME_PATTERN_LENGTH} characters.`);
  }
  if (/[=<>]/.test(trimmed)) {
    throw new ReleaseGroupNameError('Google does not accept =, < or > in a group name.');
  }
  return trimmed;
}

/**
 * The group's name for one person. A person with no name on record is named by
 * the local part of their old address, so the group never ends up nameless or
 * named " (offboarded)". Characters Google refuses (=, <, >), which a
 * person's name can carry, are dropped. The result is cut to the length Google
 * accepts.
 */
export function releaseGroupName(
  pattern: string | null | undefined,
  variables: Record<string, string | null | undefined>,
  oldLocalPart: string,
): string {
  const vars: Record<string, string> = {};
  for (const [k, v] of Object.entries(variables)) vars[k] = String(v ?? '');
  if (!vars.full_name?.trim()) vars.full_name = oldLocalPart;
  if (!vars.first_name?.trim()) vars.first_name = oldLocalPart;
  const filled = fillTemplateVariables(String(pattern || '').trim() || DEFAULT_RELEASE_GROUP_NAME, vars)
    .replace(REFUSED_NAME_CHARACTERS, '')
    .replace(/\s+/g, ' ')
    .trim();
  return (filled || oldLocalPart.replace(REFUSED_NAME_CHARACTERS, '')).slice(0, MAX_GROUP_NAME_LENGTH).trim();
}

/**
 * The description the release step gives the group it creates on an old
 * address. It is also how the step knows a group is its own: on a re-run it
 * adds a member to, or changes the settings of, only a group with exactly
 * this description.
 */
export function releasedGroupDescription(oldEmail: string): string {
  return `Keeps mail to ${oldEmail.toLowerCase()} arriving after the account was offboarded.`;
}
