import type { ExplorePublicMetric } from '@bike4mind/common';

const PUBLIC_EVENT_PATH = '/api/explore/public-event';

let visitCounted = false;

/**
 * Counts something a signed-out visitor did in Explore. The metric's name is all that is sent, and the
 * server only adds one to that day's total. A plain fetch rather than the api client: a lost count must
 * never surface to the visitor.
 */
export function countExplorePublicEvent(metric: ExplorePublicMetric): void {
  try {
    void fetch(PUBLIC_EVENT_PATH, {
      method: 'POST',
      // Cookies could tie a count to a person, and the route needs none.
      credentials: 'omit',
      // A Sign up click leaves the page at once, which would cancel a plain request.
      keepalive: true,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ metric }),
    }).catch(() => undefined);
  } catch {
    // A browser that rejects the keepalive option outright.
  }
}

/** Counts a visit once per page load. Kept in memory only, so nothing is left on the visitor's device. */
export function countExplorePublicVisit(): void {
  if (visitCounted) return;
  visitCounted = true;
  countExplorePublicEvent('visit');
}
