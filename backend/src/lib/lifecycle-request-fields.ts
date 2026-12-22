/**
 * The columns of a lifecycle request (user_requests) that an update may set.
 * Its own module so a test that mocks the request service still finds it.
 * Status, type, organization and the approval columns change only through
 * their own steps (approve, reject, cancel), never through an update.
 */
export const UPDATABLE_REQUEST_FIELDS = [
  'email',
  'first_name',
  'last_name',
  'personal_email',
  'start_date',
  'end_date',
  'template_id',
  'job_title_name',
  'department_id',
  'reports_to_id',
  'location',
  'metadata',
] as const;

export type UpdatableRequestField = (typeof UPDATABLE_REQUEST_FIELDS)[number];

const UPDATABLE = new Set<string>(UPDATABLE_REQUEST_FIELDS);

/** The keys of `body` that are not updatable fields, in order. */
export function unknownRequestFields(body: unknown): string[] {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return [];
  return Object.keys(body).filter((k) => !UPDATABLE.has(k));
}

/** A key an update may not set reached the service. */
export class UnknownRequestFieldError extends Error {
  constructor(readonly fields: string[]) {
    super(`Not an updatable field: ${fields.join(', ')}`);
    this.name = 'UnknownRequestFieldError';
  }
}
