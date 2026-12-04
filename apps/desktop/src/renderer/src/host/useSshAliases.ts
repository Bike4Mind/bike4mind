import { useEffect, useState } from 'react';
import type { HostEntry, SshAliasEntry, SshHostRouteEntry } from '@shared/hostConnection';
import type { SshHostRoute } from '@shared/sshTarget';

const message = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/**
 * The aliases of `~/.ssh/config`, read when the set of registered hosts changes (an add or a
 * remove) and on window focus, when the user may have edited the file elsewhere; not on a timer.
 * A failed re-read keeps the last aliases and sets `error`.
 */
export function useSshAliases(entries: readonly HostEntry[]): {
  aliases: SshAliasEntry[] | null;
  error: string | null;
} {
  const [aliases, setAliases] = useState<SshAliasEntry[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [reread, setReread] = useState(0);
  useEffect(() => {
    const refresh = () => setReread(count => count + 1);
    window.addEventListener('focus', refresh);
    return () => window.removeEventListener('focus', refresh);
  }, []);
  const key = entries
    .filter(entry => entry.kind === 'remote')
    .map(entry => entry.hostId)
    .join('\n');
  useEffect(() => {
    let live = true;
    window.b4m.host
      .sshAliases()
      .then(next => {
        if (!live) return;
        setAliases(next);
        setError(null);
      })
      .catch((failure: unknown) => live && setError(`Could not read your SSH config. ${message(failure)}`));
    return () => {
      live = false;
    };
  }, [key, reread]);
  return { aliases, error };
}

const remoteKey = (entries: readonly HostEntry[]): string =>
  entries
    .filter(entry => entry.kind === 'remote')
    .map(entry => `${entry.hostId}:${entry.label}`)
    .join('\n');

/**
 * Each saved remote host's first route, keyed by hostId; read again when a host is added,
 * removed or renamed (a merge or a moved route changes the label), not on a timer.
 */
export function useSshHostRoutes(entries: readonly HostEntry[]): ReadonlyMap<string, SshHostRoute> {
  const [routes, setRoutes] = useState<ReadonlyMap<string, SshHostRoute>>(new Map());
  const key = remoteKey(entries);
  useEffect(() => {
    if (!key) {
      setRoutes(new Map());
      return;
    }
    let live = true;
    window.b4m.host
      .sshHostRoutes()
      .then((next: SshHostRouteEntry[]) => live && setRoutes(new Map(next.map(entry => [entry.hostId, entry.route]))))
      .catch((failure: unknown) => console.warn('Could not read how the hosts are reached', failure));
    return () => {
      live = false;
    };
  }, [key]);
  return routes;
}

/** The route a registered host is reached by (an alias or a typed target); null until read, or for the local host. */
export function useHostRoute(entry: HostEntry): SshHostRoute | null {
  return useSshHostRoutes([entry]).get(entry.hostId) ?? null;
}
