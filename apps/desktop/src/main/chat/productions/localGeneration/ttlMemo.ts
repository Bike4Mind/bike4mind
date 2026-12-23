interface Entry<T> {
  at: number;
  ttl: number;
  value: Promise<T>;
  version?: string;
}

/**
 * Keeps one async result per key for `ttlMs` (or `ttlFor(value)` once it resolves), sharing an in-flight call; a
 * rejected call is not kept. A new version replaces the entry for that key.
 */
export function createTtlMemo<T>(ttlMs: number, now: () => number = () => Date.now(), ttlFor?: (value: T) => number) {
  const entries = new Map<string, Entry<T>>();
  return {
    get(key: string, load: () => Promise<T>, version?: string): Promise<T> {
      const hit = entries.get(key);
      if (hit && hit.version === version && now() - hit.at < hit.ttl) return hit.value;
      const entry: Entry<T> = { at: now(), ttl: ttlMs, value: load(), version };
      entries.set(key, entry);
      entry.value.then(
        value => {
          if (ttlFor) entry.ttl = ttlFor(value);
        },
        () => {
          if (entries.get(key) === entry) entries.delete(key);
        }
      );
      return entry.value;
    },
    delete(key: string, value: Promise<T>): void {
      if (entries.get(key)?.value === value) entries.delete(key);
    },
    clear(): void {
      entries.clear();
    },
  };
}
