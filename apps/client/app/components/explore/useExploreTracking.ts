import { useCallback, useEffect, useRef } from 'react';
import type { ExploreItem, ExploreOpenSource, ExploreView } from '@bike4mind/common';
import { ExploreEvents } from '@bike4mind/common';
import { useLogEvent } from '@client/app/hooks/data/analytics';
import { countExplorePublicEvent, countExplorePublicVisit } from '@client/app/utils/explorePublicBeacon';
import { useExploreVisitor } from './exploreVisitor';

/** Coming back to a tab hidden for this long is a new visit. */
export const NEW_VISIT_AFTER_MS = 30 * 60 * 1000;

export type TrackPageOpened = (item: ExploreItem, source: ExploreOpenSource) => void;

/** Logs Explore events of signed-in people. Signed-out visitors only add to daily totals, sent apart from these. */
function useExploreLog() {
  const { mutate } = useLogEvent();
  const isSignedOut = useExploreVisitor() !== null;
  return useCallback(
    (event: Parameters<typeof mutate>[0]) => {
      if (!isSignedOut) mutate(event);
    },
    [mutate, isSignedOut]
  );
}

/**
 * Records one event per search: the same text under another tab, tag or refetch is not a new one. `query`
 * is the settled search and is never sent; `resultCount` is null while its results load.
 */
export function useExploreSearchTracking(query: string | undefined, resultCount: number | null) {
  const logEvent = useExploreLog();
  const loggedQuery = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (!query) {
      loggedQuery.current = undefined;
      return;
    }
    if (resultCount === null || loggedQuery.current === query) return;
    loggedQuery.current = query;
    logEvent({ type: ExploreEvents.EXPLORE_SEARCHED, metadata: { resultCount } });
  }, [query, resultCount, logEvent]);
}

/**
 * Records visits, Quick look and page opens. The viewer's own pages are left out. For a signed-out visitor
 * it counts one visit per page load and page opens, nothing else.
 */
export function useExploreTracking(tab: ExploreView) {
  const logEvent = useExploreLog();
  const isSignedOut = useExploreVisitor() !== null;

  const tabRef = useRef(tab);
  useEffect(() => {
    tabRef.current = tab;
  }, [tab]);

  const visitLogged = useRef(false);
  useEffect(() => {
    if (isSignedOut) {
      countExplorePublicVisit();
      return;
    }
    const logVisit = () => logEvent({ type: ExploreEvents.EXPLORE_VIEWED, metadata: { tab: tabRef.current } });
    if (!visitLogged.current) {
      visitLogged.current = true;
      logVisit();
    }
    let hiddenAt: number | null = null;
    const onVisibilityChange = () => {
      if (document.visibilityState === 'hidden') {
        hiddenAt = Date.now();
        return;
      }
      if (hiddenAt !== null && Date.now() - hiddenAt >= NEW_VISIT_AFTER_MS) logVisit();
      hiddenAt = null;
    };
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => document.removeEventListener('visibilitychange', onVisibilityChange);
  }, [logEvent, isSignedOut]);

  const trackQuickLook = useCallback(
    (item: ExploreItem) => {
      if (item.isOwn) return;
      logEvent({ type: ExploreEvents.EXPLORE_QUICK_LOOK_OPENED, metadata: { publicId: item.publicId, tab } });
    },
    [logEvent, tab]
  );

  const trackPageOpened = useCallback<TrackPageOpened>(
    (item, source) => {
      if (item.isOwn) return;
      if (isSignedOut) {
        countExplorePublicEvent('page_open');
        return;
      }
      logEvent({ type: ExploreEvents.EXPLORE_PAGE_OPENED, metadata: { publicId: item.publicId, tab, source } });
    },
    [logEvent, isSignedOut, tab]
  );

  return { trackQuickLook, trackPageOpened };
}
