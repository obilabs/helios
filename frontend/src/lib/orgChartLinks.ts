/**
 * Where "open this person" goes from the org chart. In the admin console it is
 * the Users page searched for their email, the same place the header search
 * sends you. In the employee view it is the People directory searched for them,
 * because the Users page is for administrators only.
 */
export function orgChartUserLink(email: string, view: 'admin' | 'user' = 'admin'): string {
  const q = encodeURIComponent(email);
  return view === 'admin' ? `/admin/users?search=${q}` : `/people?search=${q}`;
}
