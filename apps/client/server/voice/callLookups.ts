// Per-call cache for the per-user lookups ChatCompletionProcess makes on every turn (its
// `reuseLookup` option): the turns of one call read keys, tool availability and lake access once.
import { createHash } from 'node:crypto';

// Spans the turns of a call while a key added or removed mid-call still takes effect within a minute.
export const CALL_LOOKUP_TTL_MS = 60_000;
// A later turn waits on a load still in flight only this long; past it the load may be stuck on a dead socket.
export const CALL_LOOKUP_JOIN_MS = 2_000;
const MAX_CALLS = 500;

interface Entry {
  value: Promise<unknown>;
  loadedAt: number;
  settled: boolean;
}

interface Call {
  lookups: Map<string, Entry>;
  usedAt: number;
}

export type ReuseLookup = <T>(name: string, load: () => Promise<T>, reusable?: (value: T) => boolean) => Promise<T>;

export function createCallLookupStore({ now = Date.now, maxCalls = MAX_CALLS } = {}) {
  // Least recently used first: a used call is moved to the end.
  const calls = new Map<string, Call>();

  const sweep = (t = now()) => {
    for (const [key, call] of calls) {
      if (calls.size <= maxCalls && t - call.usedAt < CALL_LOOKUP_TTL_MS) break;
      calls.delete(key);
    }
  };

  return {
    /**
     * `callKey` must identify one caller's call; every claim that shapes a lookup has to be in it.
     * `onLoad` hears each lookup this call reads fresh rather than reuses.
     */
    forCall(callKey: string, onLoad?: (name: string) => void): ReuseLookup {
      // Held as a digest: the key is a bearer token, and decrypted keys sit next to it.
      const key = createHash('sha256').update(callKey).digest('base64');
      return <T>(name: string, load: () => Promise<T>, reusable?: (value: T) => boolean): Promise<T> => {
        const t = now();
        const call = calls.get(key) ?? { lookups: new Map<string, Entry>(), usedAt: t };
        calls.delete(key);
        call.usedAt = t;
        calls.set(key, call);
        sweep(t);

        const hit = call.lookups.get(name);
        const age = hit ? t - hit.loadedAt : Infinity;
        if (hit && age < CALL_LOOKUP_TTL_MS && (hit.settled || age < CALL_LOOKUP_JOIN_MS)) {
          return hit.value as Promise<T>;
        }
        onLoad?.(name);
        const value = new Promise<T>(resolve => resolve(load()));
        const entry: Entry = { value, loadedAt: t, settled: false };
        call.lookups.set(name, entry);
        const forget = () => {
          if (call.lookups.get(name) === entry) call.lookups.delete(name);
        };
        const keep = (result: T) => {
          try {
            return !reusable || reusable(result);
          } catch {
            return false;
          }
        };
        value.then(result => {
          entry.settled = true;
          if (!keep(result)) forget();
        }, forget);
        return value;
      };
    },
    sweep,
    size: () => calls.size,
  };
}

/** One store per process; the voice turns of a call land on whichever task the load balancer picks. */
export const callLookups = createCallLookupStore();
// Turns sweep as they go; this drops a quiet process's last calls, decrypted keys included.
setInterval(() => callLookups.sweep(), CALL_LOOKUP_TTL_MS).unref();
