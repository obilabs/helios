/**
 * The words to show for an error the server sent.
 *
 * Helios answers with `error` in two shapes: a plain string, or
 * `{ code, message }` from the shared response helpers. Screens wrote
 * `data.error || 'Something failed'` and put the result on the page. With the
 * second shape that is an object, and React refuses to render an object, so a
 * single refused request took the whole app to "Something went wrong".
 *
 * Use this wherever an error from a response body becomes text.
 */
export function errorText(value: unknown, fallback: string): string {
  if (typeof value === 'string') return value || fallback;
  if (value && typeof value === 'object') {
    const message = (value as { message?: unknown }).message;
    if (typeof message === 'string' && message) return message;
  }
  return fallback;
}
