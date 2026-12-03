/**
 * What a person who is not an admin may see about colleagues in the user list:
 * the fields a directory, a people picker and search need. Private and
 * administrative fields (personal email, mobile phone, sign-in history,
 * external account ids, employment and guest details) stay with admins.
 */
const DIRECTORY_FIELDS = [
  'id',
  'email',
  'firstName',
  'lastName',
  'jobTitle',
  'department',
  'location',
  'reportingManagerId',
  'avatarUrl',
  'workPhone',
  'workPhoneExtension',
  'timezone',
  'userType',
  'accountPurpose',
  'isActive',
] as const;

export function directoryView<T extends Record<string, unknown>>(user: T): Partial<T> {
  const out: Partial<T> = {};
  for (const key of DIRECTORY_FIELDS) {
    if (key in user) (out as Record<string, unknown>)[key] = user[key];
  }
  return out;
}
