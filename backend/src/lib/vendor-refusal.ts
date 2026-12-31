/**
 * Whether Google or Microsoft refused a request: it answered, and did nothing.
 * Without that (no answer, a time-out, an error on their side) the change may have
 * been made all the same.
 */
export const isRefusal = (status: unknown): boolean => Number(status) >= 400 && Number(status) < 500 && Number(status) !== 408;
