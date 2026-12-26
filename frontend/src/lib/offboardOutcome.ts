/**
 * Reading the answer of POST /api/v1/lifecycle/offboard (pure, side-effect free).
 * It takes `data`, as lib/lifecycleApi's runOffboarding returns it:
 * `{ succeeded, steps_completed, steps_failed, steps_skipped, errors }`, or the
 * scheduled action for a scheduled offboarding.
 *
 * The route answers 200 for a clean run and 207 for anything else, and 207 is
 * still "ok" to fetch. "Anything else" covers two different things:
 *
 *  - the run happened and some steps failed (steps are listed), and
 *  - the server refused the run before its first step, for example a template
 *    that hands things to the manager for a person who has none. Then no step
 *    is listed at all, only `errors`.
 *
 * The screen used to tell them apart by the number of failed steps, so a
 * refused run read as a success: "Offboarding Initiated ... has run.
 * 0 completed, 0 failed, 0 skipped", with the reason dropped (2026-12-07).
 */
export interface OffboardRun {
  completed: string[];
  failed: string[];
  skipped: string[];
  errors: string[];
}

export interface OffboardOutcome {
  /** The server did nothing: stay on the form and show `reasons`. */
  refused: boolean;
  /**
   * The run happened and no step failed. It can still carry notes (`run.errors`):
   * things the template asked for that Helios does not do yet, which the admin
   * has to do by hand. Those are shown, but they are not failures.
   */
  clean: boolean;
  /** Why, in the server's words. Never empty when `refused` is true. */
  reasons: string[];
  run: OffboardRun;
}

const strings = (v: unknown): string[] =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && x.trim() !== '') : [];

/** The step name the server reports when it stops before the first step. */
const PRE_RUN_STEP = 'validate_config';

export function readOffboardAnswer(answer: unknown): OffboardOutcome {
  const data = (answer && typeof answer === 'object' ? answer : {}) as Record<string, unknown>;
  const run: OffboardRun = {
    completed: strings(data.steps_completed),
    failed: strings(data.steps_failed),
    skipped: strings(data.steps_skipped),
    errors: strings(data.errors),
  };
  const said = data.succeeded === false;
  const nothingRan = run.completed.length === 0 && run.failed.every((s) => s === PRE_RUN_STEP);
  const refused = said && nothingRan;
  const reasons = run.errors.length > 0
    ? run.errors
    : refused
      ? ['The server did not start this offboarding and gave no reason. Nothing was changed.']
      : [];
  return {
    refused,
    clean: !said && run.failed.length === 0,
    reasons,
    run,
  };
}
