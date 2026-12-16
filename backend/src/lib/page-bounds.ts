/**
 * LIMIT and OFFSET for a query, as whole numbers. A value that is not a
 * whole number (NaN, Infinity, a fraction, a negative) never reaches SQL:
 * the limit falls back to its default and is capped, the offset to 0.
 */
export function pageBounds(
  limit: unknown,
  offset: unknown,
  defaults: { limit: number; max: number },
): { limit: number; offset: number } {
  const whole = (v: unknown) => typeof v === 'number' && Number.isSafeInteger(v);
  const l = whole(limit) && (limit as number) >= 1 ? Math.min(limit as number, defaults.max) : defaults.limit;
  const o = whole(offset) && (offset as number) >= 0 ? (offset as number) : 0;
  return { limit: l, offset: o };
}
