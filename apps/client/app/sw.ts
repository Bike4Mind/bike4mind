/// <reference no-default-lib="true" />
/// <reference lib="esnext" />
/// <reference lib="webworker" />
import { defaultCache } from '@serwist/turbopack/worker';
import type { PrecacheEntry, SerwistGlobalConfig } from 'serwist';
import { Serwist, StaleWhileRevalidate, NetworkOnly } from 'serwist';
import { bypassesServiceWorker, isNeverCached } from './swRoutes';

// TypeScript declaration for the precache-manifest injection point
// (`self.__SW_MANIFEST`), replaced with the actual manifest at build time.
declare global {
  interface WorkerGlobalScope extends SerwistGlobalConfig {
    __SW_MANIFEST: (PrecacheEntry | string)[] | undefined;
  }
}

declare const self: ServiceWorkerGlobalScope;

const serwist = new Serwist({
  precacheEntries: self.__SW_MANIFEST,
  skipWaiting: true,
  clientsClaim: true,
  navigationPreload: true,
  // Silence serwist's dev-mode per-request chatter (`No route found for:`,
  // `Router is responding to:`, etc.) that runs inside the SW and can't be
  // filtered by the main-thread console-override in suppressSerwistWarnings.
  disableDevLogs: true,
  runtimeCaching: [
    // API routes, published artifact pages and cross-origin media are never cached (see isNeverCached).
    // Registered BEFORE defaultCache because its broad `.js`/catch-all matchers would otherwise grab
    // them. First matching route wins, so this must come first.
    {
      matcher: ({ url, sameOrigin }) => isNeverCached(url, sameOrigin),
      handler: new NetworkOnly(),
    },
    ...defaultCache,
    // Additional Google Fonts caching
    {
      matcher: ({ url }) => url.hostname === 'fonts.googleapis.com' || url.hostname === 'fonts.gstatic.com',
      handler: new StaleWhileRevalidate(),
    },
  ],
  fallbacks: {
    entries: [
      {
        url: '/~offline',
        matcher({ request }) {
          return request.destination === 'document';
        },
      },
    ],
  },
});

// Let Web Worker / Shared Worker entrypoint requests bypass the service worker.
//
// Turbopack (Next 16.2.x) loads module workers via a tiny bootstrap entrypoint chunk
// and passes the chunk manifest in the worker URL **fragment** (`#params=...`) for
// dedicated workers. Per the HTML spec, a dedicated worker's `self.location` is set to
// the *response* URL - and a Response served from a cache (or any `respondWith`) has no
// fragment. Serwist's `defaultCache` matches `/_next/static/**.js`, so if the SW answers
// the worker-entrypoint fetch, the `#params=` config is stripped and the worker aborts
// with "Uncaught Error: Missing worker bootstrap config" (breaks the premium solver race
// and the pyodide runner in prod, where the SW is active; dev has no SW so it works).
//
// Do NOT `respondWith` here - even a NetworkOnly response drops the fragment. Running
// first and calling `stopImmediatePropagation()` keeps Serwist's fetch handler from
// responding, so the browser performs its native fetch and the worker location keeps its
// fragment. Registered BEFORE `serwist.addEventListeners()` so it runs first.
//
// The Turnstile, analytics and ad-pixel origins take the same exit (see bypassesServiceWorker).
//
// So do keepalive requests, sent while their page unloads (a temporary chat's DELETE on close, see
// hooks/useCloseTemporaryChat.ts): the worker's re-fetch could be dropped with the page, while the
// browser's own keepalive fetch outlives it.
self.addEventListener('fetch', (event: FetchEvent) => {
  const dest = event.request.destination;
  if (
    event.request.keepalive ||
    dest === 'worker' ||
    dest === 'sharedworker' ||
    bypassesServiceWorker(new URL(event.request.url))
  ) {
    event.stopImmediatePropagation();
  }
});

serwist.addEventListeners();
