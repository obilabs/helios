/**
 * The typed refusal of a lifecycle request step (approve, reject, cancel).
 * Its own module, so a test that mocks the request service still finds it.
 */
export class LifecycleRequestStateError extends Error {
  constructor(
    readonly code: 'request_not_found' | 'invalid_state',
    message: string,
    readonly status?: string,
  ) {
    super(message);
    this.name = 'LifecycleRequestStateError';
  }
}
