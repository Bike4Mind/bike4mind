interface Entry<T> {
  at: number;
  value: Promise<T>;
}

/** Keeps one async result per key for `ttlMs`, sharing an in-flight call; a rejected call is not kept. */
export function createTtlMemo<T>(ttlMs: number, now: () => number = () => Date.now()) {
  const entries = new Map<string, Entry<T>>();
  return {
    get(key: string, load: () => Promise<T>): Promise<T> {
      const hit = entries.get(key);
      if (hit && now() - hit.at < ttlMs) return hit.value;
      const entry: Entry<T> = { at: now(), value: load() };
      entries.set(key, entry);
      entry.value.catch(() => {
        if (entries.get(key) === entry) entries.delete(key);
      });
      return entry.value;
    },
    delete(key: string): void {
      entries.delete(key);
    },
    clear(): void {
      entries.clear();
    },
  };
}
