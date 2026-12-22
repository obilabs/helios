/**
 * The person someone reports to is `reports_to_id` in every request body,
 * reply and query string. The names it had before are refused with 400, not
 * ignored: an ignored manager would leave a person without one (or clear it)
 * and an ignored filter would answer with everything.
 */
const RETIRED_NAMES = ['reportingManagerId', 'managerId', 'manager_id']; // vocabulary-allow: the retired names, quoted to refuse them

/**
 * The first retired reports-to name present in `source` (a body, a query or a
 * nested settings object), or null.
 */
export function retiredReportsToName(source: unknown): string | null {
  if (!source || typeof source !== 'object' || Array.isArray(source)) return null;
  const obj = source as Record<string, unknown>;
  for (const name of RETIRED_NAMES) {
    if (obj[name] !== undefined) return name;
  }
  return null;
}

/** The refusal message for a retired name. */
export function retiredReportsToMessage(name: string): string {
  return `${name} is no longer accepted; use reports_to_id.`;
}
