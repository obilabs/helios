/**
 * The typed refusal of a step on a scheduled action (change, approve, reject,
 * cancel) or a lifecycle task (complete, skip): the thing is missing or in a
 * state the step does not apply to. Its own module, so a test that mocks the
 * services still finds it.
 */
export class LifecycleStepStateError extends Error {
  constructor(
    readonly code: 'task_not_found' | 'invalid_state',
    message: string,
    readonly status?: string,
  ) {
    super(message);
    this.name = 'LifecycleStepStateError';
  }
}
