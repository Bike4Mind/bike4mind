/** Settles with `work`, or rejects with the signal's reason as soon as it aborts, whichever comes first. */
export function untilStopped<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
    work.then(
      value => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      }
    );
  });
}

/** A best-effort step: undefined when it fails, but a stop still ends the whole capture. */
export async function attempt<T>(work: () => Promise<T>, signal: AbortSignal): Promise<T | undefined> {
  try {
    return await untilStopped(work(), signal);
  } catch (error) {
    if (signal.aborted) throw error;
    return undefined;
  }
}

/** Waits `ms`, rejecting early with the signal's reason. */
export function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return untilStopped(new Promise<void>(resolve => setTimeout(resolve, ms)), signal);
}
