/**
 * Where "open this person" goes from the org chart: the Users page, searched
 * for their email, the same place the header search sends you.
 */
export function orgChartUserLink(email: string): string {
  return `/admin/users?search=${encodeURIComponent(email)}`;
}
