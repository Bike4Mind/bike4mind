export class OperationDeadlineError extends Error {
  constructor(readonly deadlineMS: number) {
    super(`Database operation exceeded its ${deadlineMS}ms deadline`);
    this.name = 'OperationDeadlineError';
  }
}

/**
 * Rejects once `ms` elapses without interrupting the driver operation, which runs on to its own
 * maxTimeMS or socket timeout, so a write may still land after this rejects (the race absorbs a late
 * rejection). Multi-step work checks `expired` before starting its next step.
 */
export async function withinDeadline<T>(ms: number, operation: (expired: () => boolean) => Promise<T>): Promise<T> {
  let expired = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      operation(() => expired),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          expired = true;
          reject(new OperationDeadlineError(ms));
        }, ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
