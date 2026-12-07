/**
 * What to tell the admin after a restore, when "restored" alone would leave
 * something out (PATCH /organization/users/:id/restore).
 *
 * - The Google account was past Google's 20 days and was re-created from a
 *   snapshot: say what came back and what did not.
 * - The Google account was never deleted, so only the Helios record was
 *   restored: the API says so in plain words, and those words are shown.
 *
 * Null for an ordinary restore.
 */

interface RestoreAnswer {
  message?: string;
  data?: { heliosOnly?: boolean } | null;
  recreated?: {
    takenAt?: string;
    restored?: { groups: number; licenses: number };
    failures?: string[];
  } | null;
}

export function restoreNotice(email: string, answer: RestoreAnswer | null | undefined): string | null {
  const r = answer?.recreated;
  if (r) {
    const parts = [`${email} was re-created in Google from the snapshot taken ${String(r.takenAt).slice(0, 10)}`];
    if (r.restored) parts.push(`${r.restored.groups} group(s) and ${r.restored.licenses} licence(s) restored`);
    if (Array.isArray(r.failures) && r.failures.length) parts.push(`not restored: ${r.failures.join(', ')}`);
    parts.push('The user signs in with a one-time password set by an admin.');
    return parts.join('. ');
  }
  if (answer?.data?.heliosOnly && answer.message) return answer.message;
  return null;
}
