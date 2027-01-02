const endsAt = new WeakMap<AbortSignal, number>();

/** Runs work for at most `ms`, and takes no answer that comes later. When the time is up, or the work is done, its signal stops whatever is still running. */
export async function withinDeadline<T>(work: (signal: AbortSignal) => Promise<T>, ms: number): Promise<T> {
  const stop = new AbortController();
  endsAt.set(stop.signal, performance.now() + ms);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const late = new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new Error("deadline")), ms); });
    const result = await Promise.race([work(stop.signal), late]);
    // A busy process can deliver a late answer before the timer that should have ended it.
    assertInTime(stop.signal);
    return result;
  } finally {
    clearTimeout(timer);
    stop.abort();
  }
}

/**
 * Throws when the work's time is up. Call it right before sending too: no timer can fire while a large request is being prepared, so
 * the signal alone can still look live after its time.
 */
export function assertInTime(signal: AbortSignal | undefined): void {
  if (signal && (signal.aborted || performance.now() >= (endsAt.get(signal) ?? Infinity))) throw new Error("deadline");
}
