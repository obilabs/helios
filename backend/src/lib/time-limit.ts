/**
 * Waits for `work` for at most `ms`, then throws `message`. The work itself is
 * not stopped: its answer, if one still comes, is not used.
 */
export async function withinTime<T>(work: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const over = new Promise<never>((_done, fail) => { timer = setTimeout(() => fail(new Error(message)), ms); });
  try {
    return await Promise.race([work, over]);
  } finally {
    clearTimeout(timer);
  }
}
