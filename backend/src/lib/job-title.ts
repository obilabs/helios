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

/** Bulk CSV files also took a bare `title` column for the job title. */
const RETIRED_HEADERS = [...RETIRED_NAMES, 'title'];

/** The first retired job title name among CSV column headers, or null. */
export function retiredJobTitleHeader(headers: readonly string[] | undefined): string | null {
  if (!headers) return null;
  const trimmed = new Set(headers.map((h) => String(h).trim()));
  return RETIRED_HEADERS.find((name) => trimmed.has(name)) ?? null;
}

/** The refusal message for a retired name. */
export function retiredJobTitleMessage(name: string): string {
  return `${name} is no longer accepted; use job_title_name.`;
}
