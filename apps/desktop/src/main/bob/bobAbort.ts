import { setTimeout as delay } from 'node:timers/promises';

/** Starts work only while active and rejects as soon as the signal aborts. */
export async function untilStopped<T>(work: () => Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted();
  const aborted = Promise.withResolvers<never>();
  const onAbort = () => aborted.reject(signal.reason);
  signal.addEventListener('abort', onAbort, { once: true });
  try {
    const start = async () => work();
    return await Promise.race([aborted.promise, start()]);
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}

/** A best-effort step: undefined when it fails, but a stop still ends the whole capture. */
export async function attempt<T>(work: () => Promise<T>, signal: AbortSignal): Promise<T | undefined> {
  try {
    return await untilStopped(work, signal);
  } catch {
    signal.throwIfAborted();
    return undefined;
  }
}

/** Waits `ms`, rejecting early with the signal's reason. */
export async function sleep(ms: number, signal: AbortSignal): Promise<void> {
  try {
    await delay(ms, undefined, { signal });
  } catch (error) {
    signal.throwIfAborted();
    throw error;
  }
}
