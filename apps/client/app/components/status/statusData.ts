import { useMemo, useSyncExternalStore } from 'react';
import { createFetchDataSource, sharedStatusStore, type StatusDataSource } from '@bike4mind/status-ui/data';
import { externalStatusOrigin, statusPermalinkBase } from '@client/app/routes/status/statusSite';

let source: StatusDataSource | null = null;

/**
 * The one data source for the in-app status page, the incident banner and the status link, so they share
 * one poller. With a status site it reads the site's published files: /api/status answers 404 there.
 */
export function statusDataSource(): StatusDataSource {
  if (!source) {
    const site = externalStatusOrigin();
    source = site
      ? createFetchDataSource({ baseUrl: `${site}/data/v1`, hosted: true })
      : createFetchDataSource({ baseUrl: '/api/status', flatNames: true, hosted: false });
  }
  return source;
}

export const statusPageUrl = (): string => statusPermalinkBase(window.location.origin);

/**
 * The status page URL, or null while this app's own page is not known to be serving (it is off by
 * default). Reads the shared store without starting it: the banner keeps it polling for signed-in users
 * while the status page is served or an external site is configured.
 */
export function useStatusPageHref(): string | null {
  const { store } = useMemo(() => sharedStatusStore(statusDataSource()), []);
  const serving = useSyncExternalStore(
    store.subscribe,
    () => store.getState().summary !== null,
    () => false
  );
  return externalStatusOrigin() || serving ? statusPageUrl() : null;
}
