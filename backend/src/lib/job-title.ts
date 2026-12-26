/**
 * A person's job title is `job_title_name` (the title's text) in every request
 * body, reply, bulk row and CSV column. The names it had before are refused
 * with 400, not ignored: an ignored title would leave a person with none, or
 * with the template's, and say nothing.
 */
const RETIRED_NAMES = ['jobTitle', 'job_title', 'jobTitleId']; // vocabulary-allow: the retired names, quoted to refuse them

/**
 * The first retired job title name present in `source` (a body, a query, a
 * nested settings object or a bulk row), or null.
 */
export function retiredJobTitleName(source: unknown): string | null {
  if (!source || typeof source !== 'object' || Array.isArray(source)) return null;
  const obj = source as Record<string, unknown>;
  for (const name of RETIRED_NAMES) {
    if (obj[name] !== undefined) return name;
  }
  return null;
}

/**
 * In a scheduled onboarding's `config_overrides` the template's own field name
 * (now `default_job_title`) is refused as well: it once set the title there, and
 * would now be stored and not read.
 */
const RETIRED_OVERRIDE_NAMES = [...RETIRED_NAMES, 'defaultJobTitle', 'default_job_title'];

/** The first retired job title name present in an onboarding's `config_overrides`, or null. */
export function retiredJobTitleOverride(overrides: unknown): string | null {
  if (!overrides || typeof overrides !== 'object' || Array.isArray(overrides)) return null;
  const obj = overrides as Record<string, unknown>;
  return RETIRED_OVERRIDE_NAMES.find((name) => obj[name] !== undefined) ?? null;
}

/**
 * Bulk CSV files also took a bare `title` column for the job title. Headers
 * are compared without regard to case, so a spreadsheet's `Title` or
 * `Job Title` is refused too, not dropped.
 */
const RETIRED_HEADERS = new Set([...RETIRED_NAMES, 'title', 'job title'].map((name) => name.toLowerCase()));

/** The first retired job title column among CSV headers, as the file wrote it, or null. */
export function retiredJobTitleHeader(headers: readonly string[] | undefined): string | null {
  if (!headers) return null;
  return headers.map((h) => String(h).trim()).find((h) => RETIRED_HEADERS.has(h.toLowerCase())) ?? null;
}

/** The refusal message for a retired name. */
export function retiredJobTitleMessage(name: string): string {
  return `${name} is no longer accepted; use job_title_name.`;
}
