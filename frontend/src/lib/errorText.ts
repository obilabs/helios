/**
 * The words to show for an error the server sent.
 *
 * Helios answers with `error` in two shapes: a plain string (routes not yet
 * on core's shapes), or `{ code, message, details? }` (core's error shape,
 * which every shared refusal uses: a missing permission, the target rule, no
 * session, CSRF, API keys). Screens wrote `data.error || 'Something failed'`
 * and put the result on the page. With the second shape that is an object,
 * and React refuses to render an object, so a single refused request took the
 * whole app to "Something went wrong".
 *
 * Use this wherever an error from a response body becomes text. It reads the
 * same way `api()` does (`errorMessage` in config/api.ts), so there is one
 * reading of a refusal.
 */
import { errorMessage } from '../config/api';

export function errorText(value: unknown, fallback: string): string {
  return errorMessage({ error: value }, fallback);
}

export { refusalCode } from '../config/api';
