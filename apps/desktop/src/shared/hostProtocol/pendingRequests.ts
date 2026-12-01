type HostRequestId = string | number;

/** A request this side sent and still waits on. */
export type PendingRequest<M extends string = string> = {
  readonly method: M;
  resolve(result: unknown): void;
  reject(error: unknown): void;
};

type Entry<M extends string> = PendingRequest<M> & { timer?: ReturnType<typeof setTimeout> };

export type OpenRequestOptions = {
  /** Rejects the request with `onTimeout()` once this many ms pass without an answer. */
  timeoutMs?: number;
  onTimeout?: () => unknown;
};

/**
 * The requests one side of a host connection has sent and not yet seen answered, keyed by id. Both
 * directions use it: a client transport for its requests to the host, and the host's
 * ClientRequestRouter for its client/* requests (whose ids carry HOST_ISSUED_ID_PREFIX, so the two
 * never collide on one stream). `issueId` must not repeat within the table.
 */
export class PendingRequestTable<M extends string = string> {
  private readonly entries = new Map<HostRequestId, Entry<M>>();

  constructor(private readonly issueId: () => HostRequestId) {}

  get size(): number {
    return this.entries.size;
  }

  /** Registers a request; the caller sends it under `id`, and `result` settles when it is answered. */
  open(method: M, options: OpenRequestOptions = {}): { id: HostRequestId; result: Promise<unknown> } {
    const id = this.issueId();
    const result = new Promise<unknown>((resolve, reject) => {
      const entry: Entry<M> = { method, resolve, reject };
      const { timeoutMs, onTimeout } = options;
      if (timeoutMs !== undefined) {
        entry.timer = setTimeout(() => {
          this.entries.delete(id);
          reject(onTimeout ? onTimeout() : new Error(`${method} was not answered within ${timeoutMs} ms`));
        }, timeoutMs);
      }
      this.entries.set(id, entry);
    });
    return { id, result };
  }

  /**
   * Opens a request and writes it under its id. A write that throws fails this request at once,
   * with the thrown error, instead of leaving an entry that would reject later with no one waiting.
   */
  send(method: M, write: (id: HostRequestId) => void, options: OpenRequestOptions = {}): Promise<unknown> {
    const { id, result } = this.open(method, options);
    try {
      write(id);
    } catch (error) {
      this.take(id)?.reject(error);
    }
    return result;
  }

  /** Removes and returns the request `id` answers, or undefined when none waits under it. */
  take(id: HostRequestId | null): PendingRequest<M> | undefined {
    if (id === null) return undefined;
    const entry = this.entries.get(id);
    if (!entry) return undefined;
    this.entries.delete(id);
    clearTimeout(entry.timer);
    return entry;
  }

  /** Rejects every waiting request with `errorFor(method)` and empties the table. */
  rejectAll(errorFor: (method: M) => unknown): void {
    const waiting = [...this.entries.values()];
    this.entries.clear();
    for (const entry of waiting) {
      clearTimeout(entry.timer);
      entry.reject(errorFor(entry.method));
    }
  }
}
