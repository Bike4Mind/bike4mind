import type { SshAliasDescription } from '@shared/hostConnection';

export type AliasDescriber = {
  /** Every destination `aliases` lists, in its order; one ssh cannot resolve is left out. */
  describeAll(): Promise<SshAliasDescription[]>;
  /** One destination, through the same cache; null when ssh cannot resolve it. */
  describeOne(destination: string): Promise<SshAliasDescription | null>;
};

export type AliasDescriberOptions = {
  /**
   * The aliases (or other ssh destinations) to describe now; read on every call so a config edit
   * shows up after the cache expires.
   */
  aliases(): Promise<string[]>;
  /** One `ssh -G` resolution. */
  describe(alias: string): Promise<SshAliasDescription>;
  log(message: string): void;
  /** How long a resolved alias is kept, in ms. */
  ttlMs?: number;
  /** How many `ssh -G` run at once. */
  concurrency?: number;
  now?: () => number;
};

const DEFAULT_TTL_MS = 60_000;
const DEFAULT_CONCURRENCY = 4;

/**
 * Describes every alias in one call: each alias costs one `ssh -G` per cache lifetime however
 * often the Connections page opens, and at most `concurrency` run at once. An alias ssh cannot
 * resolve is left out of the answer and tried again on the next call.
 */
export function createAliasDescriber(options: AliasDescriberOptions): AliasDescriber {
  const { ttlMs = DEFAULT_TTL_MS, concurrency = DEFAULT_CONCURRENCY, now = Date.now } = options;
  const cache = new Map<string, { at: number; description: Promise<SshAliasDescription | null> }>();

  const resolve = (alias: string): Promise<SshAliasDescription | null> => {
    const cached = cache.get(alias);
    if (cached && now() - cached.at < ttlMs) return cached.description;
    const description = options.describe(alias).catch((error: unknown) => {
      options.log(
        `HOST: could not resolve the SSH alias ${alias}: ${error instanceof Error ? error.message : String(error)}`
      );
      cache.delete(alias);
      return null;
    });
    cache.set(alias, { at: now(), description });
    return description;
  };

  const describeAll = async (): Promise<SshAliasDescription[]> => {
    const aliases = await options.aliases();
    const known = new Set(aliases);
    for (const alias of cache.keys()) if (!known.has(alias)) cache.delete(alias);
    const results: (SshAliasDescription | null)[] = new Array<SshAliasDescription | null>(aliases.length).fill(null);
    let next = 0;
    const worker = async (): Promise<void> => {
      for (let index = next++; index < aliases.length; index = next++) {
        results[index] = await resolve(aliases[index]);
      }
    };
    await Promise.all(Array.from({ length: Math.min(concurrency, aliases.length) }, worker));
    return results.filter((description): description is SshAliasDescription => description !== null);
  };
  return { describeAll, describeOne: resolve };
}
