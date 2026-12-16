import React, { useEffect, useRef, useState } from 'react';
import snapshot from '@site/src/data/whats-new.json';
import {
  LABELS,
  WINDOW_DAYS,
  fetchCli,
  fetchDesktop,
  fetchWeb,
  mergeRefresh,
  pruneWindow,
  type FeedEntry,
  type FetchResult,
} from './feed.mjs';
import styles from './styles.module.css';

export type Product = 'web' | 'desktop' | 'cli';

const CACHE_TTL_MS = 15 * 60 * 1000;
// Only the newest page is refetched: the full 90 days of Desktop releases is several MB and the
// unauthenticated GitHub API allows 60 requests per hour per IP. Older days come from the snapshot.
const REFRESH_PAGE_SIZE = 30;

const cacheKey = (product: Product) => `whats-new:${product}`;

function readCache(product: Product): FeedEntry[] | null {
  try {
    const cached = JSON.parse(window.sessionStorage.getItem(cacheKey(product)) ?? 'null');
    if (cached && Date.now() - cached.at < CACHE_TTL_MS && Array.isArray(cached.entries)) return cached.entries;
  } catch {
    // Storage unavailable or corrupt: fall through to a network refresh.
  }
  return null;
}

function writeCache(product: Product, entries: FeedEntry[]) {
  try {
    window.sessionStorage.setItem(cacheKey(product), JSON.stringify({ at: Date.now(), entries }));
  } catch {
    // Storage full or blocked: the refresh still applies for this view.
  }
}

async function refresh(product: Product, current: FeedEntry[]): Promise<FeedEntry[]> {
  const now = new Date();
  let fresh: FetchResult;
  if (product === 'web') fresh = await fetchWeb({ now, pageSize: REFRESH_PAGE_SIZE, maxPages: 1 });
  else if (product === 'desktop') fresh = await fetchDesktop({ now, pageSize: REFRESH_PAGE_SIZE, maxPages: 1 });
  else fresh = await fetchCli({ now, publishTimes: snapshot.cli.dates });
  const next = pruneWindow(mergeRefresh(current, fresh), now);
  // A refresh that comes back empty while the snapshot has entries is treated as a bad response.
  if (next.length === 0 && current.length > 0) throw new Error('refresh returned no entries');
  writeCache(product, next);
  return next;
}

// Docusaurus Tabs remounts its children once after hydration, and the first mount's request can finish
// before it is torn down, so every mount of a product shares one request instead of aborting it.
const inFlight = new Map<Product, Promise<FeedEntry[]>>();

function refreshOnce(product: Product, current: FeedEntry[]): Promise<FeedEntry[]> {
  let pending = inFlight.get(product);
  if (!pending) {
    pending = refresh(product, current).finally(() => inFlight.delete(product));
    inFlight.set(product, pending);
  }
  return pending;
}

const formatDay = (date: string) =>
  new Date(`${date}T00:00:00Z`).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });

export default function WhatsNewFeed({ product }: { product: Product }): React.ReactElement {
  const source = snapshot[product];
  // The snapshot is windowed against its own fetch time, so server and client render the same markup.
  const [entries, setEntries] = useState<FeedEntry[]>(() =>
    source.fetchedAt ? pruneWindow(source.entries as FeedEntry[], new Date(source.fetchedAt)) : []
  );
  const root = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const element = root.current;
    if (!element) return undefined;
    let unmounted = false;
    let observer: IntersectionObserver | undefined;

    const load = async () => {
      const cached = readCache(product);
      if (cached) {
        setEntries(pruneWindow(cached, new Date()));
        return;
      }
      try {
        const next = await refreshOnce(product, entries);
        if (!unmounted) setEntries(next);
      } catch (error) {
        console.warn(`[whats-new] ${product} refresh failed, showing the snapshot`, error);
      }
    };

    // Every tab panel is mounted but only the selected one is visible, so wait until this one is shown.
    if (typeof IntersectionObserver === 'undefined') {
      void load();
    } else {
      observer = new IntersectionObserver(observed => {
        if (observed.some(item => item.isIntersecting)) {
          observer?.disconnect();
          void load();
        }
      });
      observer.observe(element);
    }
    return () => {
      unmounted = true;
      observer?.disconnect();
    };
    // The snapshot is fixed per build, so this runs once per mount.
  }, [product]);

  return (
    <div ref={root} className={styles.feed} data-testid={`whats-new-feed-${product}`}>
      {entries.length === 0 ? (
        <p className={styles.empty}>No changes in the last {WINDOW_DAYS} days.</p>
      ) : (
        entries.map(entry => (
          <article className={styles.day} key={`${entry.date}-${entry.headline}`}>
            <time className={styles.date} dateTime={entry.date}>
              {formatDay(entry.date)}
            </time>
            <div>
              <h3 className={styles.headline}>{entry.headline}</h3>
              <ul className={styles.items}>
                {entry.items.map(item => (
                  <li key={`${item.category}-${item.text}`}>
                    <span className={`${styles.pill} ${styles[item.category]}`}>{LABELS[item.category]}</span>
                    <span>{item.text}</span>
                  </li>
                ))}
              </ul>
              <p className={styles.more}>
                Full release notes:{' '}
                {entry.links.map((link, index) => (
                  <React.Fragment key={link.url}>
                    {index > 0 && ' | '}
                    <a href={link.url}>{link.text}</a>
                  </React.Fragment>
                ))}
              </p>
            </div>
          </article>
        ))
      )}
    </div>
  );
}
