'use client';

import { lazy, ReactNode, Suspense, useEffect, useState } from 'react';
import { SelectedAccountSync } from '@client/app/components/Credits/SelectedAccountSync';
import { OrgModelCatalogSync } from '@client/app/hooks/data/OrgModelCatalogSync';
import { PersistQueryClientProvider, PersistedClient, Persister } from '@tanstack/react-query-persist-client';
import { QueryClient } from '@tanstack/react-query';
import { get, set, del } from 'idb-keyval';
import { NuqsAdapter } from 'nuqs/adapters/next/pages';
import { Box, GlobalStyles } from '@mui/joy';
import CssBaseline from '@mui/joy/CssBaseline';
import { ApiProvider } from '@client/app/contexts/ApiContext';
import { resolveStorageEventRedirect } from '@client/app/utils/crossTabLogout';
import { AppTheme } from '@client/app/utils/themes';
import { WebsocketConfigProvider } from '@client/app/contexts/WebsocketConfigProvider';
import { UserProvider } from '@client/app/contexts/UserContext';
import { ServerStatusProvider, type PathnameSource } from '@client/app/contexts/ServerStatusProvider';
import DefaultMetaTags from '@client/app/components/DefaultMetaTags';
import ConfirmationModal from '@client/app/components/ConfirmationModal';
import StepUpModal from '@client/app/components/auth/StepUpModal';
import WebsocketReactQueryInvalidateListener from '@client/app/components/WebsocketReactQueryInvalidateListener';
import GenerationUpdatesListener from '@client/app/components/GenerationUpdatesListener';
import CreditBalanceSyncListener from '@client/app/components/CreditBalanceSyncListener';
import AgentExecutionSubscriber from '@client/app/components/AgentExecutionSubscriber';
import StripeCheckoutSuccessHandler from '@client/app/components/stripe/StripeCheckoutSuccessHandler';
import StripePaymentReturnHandler from '@client/app/components/stripe/StripePaymentReturnHandler';
import { Toaster } from 'sonner';
import { CookieConsentBanner } from '@client/app/components/CookieConsentBanner';
import { ClientOutdatedBanner } from '@client/app/components/ClientOutdatedBanner';
import { ImpersonationBanner } from '@client/app/components/ImpersonationBanner';
import { IncidentBanner } from '@client/app/components/status/IncidentBanner';
import { TranslationProvider } from '@client/app/contexts/TranslationProvider';
import { QuestPreparationOverlay } from '@client/app/components/QuestPreparationOverlay';
import { runLocalStorageCleanup } from '@client/app/utils/localStorageCleanup';
import { revalidateSessionOnFocus, scheduleSessionRevalidation } from '@client/app/utils/sessionBootstrap';
import { listenForSiblingRefresh } from '@client/app/utils/refreshCoordinator';
import { BRANDING_SETTINGS_QUERY_KEY } from '@client/app/hooks/data/queryKeys';

// Lazy load DevTools only when needed (development only)
const ReactQueryDevtools = lazy(() =>
  import('@tanstack/react-query-devtools').then(mod => ({
    default: mod.ReactQueryDevtools,
  }))
);

// Only persist non-user-specific queries that are safe to restore across sessions.
// Allowlist approach: new queries are excluded by default, preventing stale user data.
// Admin settings are deliberately absent: /api/settings/fetch returns more keys to an admin, so its
// result is user-specific. Reference key constants, not literals, so a renamed key can't silently drop out.
const PERSISTABLE_QUERY_KEYS = new Set<string>(['server-config-public', BRANDING_SETTINGS_QUERY_KEY[0]]);

// On a phone the notebook header (layouts/Notebook/Header.tsx) is fixed across the top, so a top-positioned toast
// starts below it, keeping sonner's own 16px phone edge gap. sonner's phone query (max-width 600px) lines up with
// the header's Joy `sm` cutoff. Only the top offset moves; desktop and bottom placement keep sonner's defaults.
const TOASTER_MOBILE_OFFSET = { top: 'calc(var(--notebook-header-height) + 16px)' };

function createIDBPersister(idbValidKey: IDBValidKey = 'reactQuery') {
  return {
    persistClient: async (client: PersistedClient) => {
      try {
        await set(idbValidKey, client);
      } catch (error) {
        console.warn('Failed to persist query client:', error);
      }
    },
    restoreClient: async () => {
      return await get<PersistedClient>(idbValidKey);
    },
    removeClient: async () => {
      await del(idbValidKey);
    },
  } as Persister;
}

const persister = createIDBPersister();

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      retry: false,
      // Off by default so a mobile signal-return (Android fires online +
      // visibilitychange/focus at once) can't trigger a broad refetch storm that
      // churns layout state and remounts the chat composer, losing typed text.
      // Queries that genuinely need it opt in explicitly (see hooks/data/*).
      refetchOnWindowFocus: false,
      refetchOnReconnect: false,
    },
    mutations: {
      retry: false,
    },
  },
});

// Next.js exposes buildId in __NEXT_DATA__ at runtime - use as cache buster
// so persisted data is discarded on new deployments.
const buildId =
  typeof window !== 'undefined'
    ? ((window as unknown as { __NEXT_DATA__?: { buildId?: string } }).__NEXT_DATA__?.buildId ?? 'dev')
    : 'dev';

// Core providers that are always needed (minimal overhead)
function CoreProviders({ children }: { children: ReactNode }) {
  return (
    <PersistQueryClientProvider
      client={queryClient}
      persistOptions={{
        persister,
        maxAge: 1000 * 60 * 60 * 4, // 4 hours (default is 24h)
        buster: buildId,
        dehydrateOptions: {
          // Replaces the default filter, so it must keep its success check: a pending query
          // dehydrates with its promise, which IndexedDB can't clone (DataCloneError).
          shouldDehydrateQuery: query => {
            const key = query.queryKey[0];
            return query.state.status === 'success' && typeof key === 'string' && PERSISTABLE_QUERY_KEYS.has(key);
          },
        },
      }}
    >
      <ApiProvider>
        <NuqsAdapter>
          <AppTheme>
            <CssBaseline />
            <GlobalStyles
              styles={{
                '& .lucide': {
                  color: 'var(--Icon-color)',
                  margin: 'var(--Icon-margin)',
                  fontSize: 'var(--Icon-fontSize, 20px)',
                  width: '1em',
                  height: '1em',
                },
              }}
            />
            {children}
          </AppTheme>
        </NuqsAdapter>
      </ApiProvider>
    </PersistQueryClientProvider>
  );
}

// Main provider component with conditional loading
// Note: WebsocketProvider is always available but only connects when accessToken exists
export function ClientProviders({ children, history }: { children: ReactNode; history?: PathnameSource }) {
  // Defer Toaster render until after hydration to avoid mismatch
  // (sonner injects a <section> element client-side that doesn't exist in server HTML)
  const [mounted, setMounted] = useState(false);

  // Run TTL-based localStorage cleanup on mount
  useEffect(() => {
    setMounted(true);
    runLocalStorageCleanup();
  }, []);

  // Cross-tab session propagation: when another tab clears the access token -
  // a voluntary logout (resetTokens()), a failed mid-session refresh (markSessionExpired()),
  // or a security-forced logout (forceLogoutTokens()) - redirect this tab to /login.
  // The 'storage' event only fires in OTHER tabs, so this won't loop.
  useEffect(() => {
    // Translate the cross-tab token change into a redirect target. resolveCrossTabRedirect
    // mirrors the in-tab 401 UX: a failed mid-session refresh -> session_expired,
    // a security-forced logout -> session_revoked, a voluntary logout -> plain /login. It
    // returns null when the other tab is still authenticated (e.g. a token refresh).
    const handleStorageChange = (e: StorageEvent) => {
      const target = resolveStorageEventRedirect(e, window.location);
      if (target) {
        window.location.replace(target);
      }
    };
    window.addEventListener('storage', handleStorageChange);
    return () => window.removeEventListener('storage', handleStorageChange);
  }, []);

  // A reload runs the bootstrap refresh on load, but nothing ran its equivalent on tab
  // refocus - see revalidateSessionOnFocus's own doc comment for why an idle tab's expired
  // token could otherwise sit unrefreshed. Both events are listened for since a tab-switch
  // fires visibilitychange while an OS-level app-switch back to the same foreground tab
  // only fires focus; the shared probeIdentity single-flight collapses a double-fire (and
  // a WebsocketContext close-probe landing at the same time) into one round trip.
  useEffect(() => {
    const handleVisibility = () => revalidateSessionOnFocus(queryClient);
    document.addEventListener('visibilitychange', handleVisibility);
    window.addEventListener('focus', handleVisibility);
    return () => {
      document.removeEventListener('visibilitychange', handleVisibility);
      window.removeEventListener('focus', handleVisibility);
    };
  }, []);

  // The focus/visibilitychange listener above only ever fires for a tab that blurs and comes
  // back - a tab that stays focused the whole time its token expires never sends either event,
  // and an already-established WebSocket carries no further auth check once open. This timer
  // is the belt to that listener's braces: it probes near the token's actual exp claim
  // regardless of focus, so recovery doesn't depend on the tab ever having lost focus at all.
  useEffect(() => scheduleSessionRevalidation(queryClient), []);

  // Adopt an access token a sibling tab just refreshed. Every tab's revalidation timer is armed
  // against the SAME exp claim (their tokens came from one login), so without this they all wake
  // within seconds of each other and each exchanges the one shared refresh cookie.
  useEffect(() => listenForSiblingRefresh(), []);

  return (
    <CoreProviders>
      {mounted && <Toaster richColors closeButton position="bottom-right" mobileOffset={TOASTER_MOBILE_OFFSET} />}
      {mounted && <CookieConsentBanner />}
      <ClientOutdatedBanner />
      <TranslationProvider>
        <DefaultMetaTags />
        <div>
          {/* WebsocketConfigProvider fetches WebSocket URL at runtime from serverConfig. */}
          {/* Kept outside UserProvider to preserve SSR compatibility — the security */}
          {/* improvement is at the API layer (serverConfig now requires auth). Pre-auth, */}
          {/* useConfig() returns undefined so the WebSocket URL stays undefined and the */}
          {/* connection is never established until the user authenticates. */}
          <WebsocketConfigProvider>
            <WebsocketReactQueryInvalidateListener />
            <GenerationUpdatesListener />
            <CreditBalanceSyncListener />
            <AgentExecutionSubscriber />
            <Suspense fallback={null}>
              <StripeCheckoutSuccessHandler />
              <StripePaymentReturnHandler />
            </Suspense>
            <UserProvider>
              <SelectedAccountSync />
              <OrgModelCatalogSync />
              <ServerStatusProvider history={history}>
                <QuestPreparationOverlay />
                <Box sx={{ display: 'flex', flexDirection: 'column', height: '100dvh' }}>
                  <ImpersonationBanner />
                  <IncidentBanner history={history} />
                  <Box sx={{ display: 'grid', gridTemplateRows: 'auto 1fr', flex: 1, minHeight: 0 }}>{children}</Box>
                </Box>
                <ConfirmationModal />
                <StepUpModal />
              </ServerStatusProvider>
            </UserProvider>
          </WebsocketConfigProvider>
        </div>
      </TranslationProvider>
      {/* Lazy load DevTools only when explicitly enabled */}
      {process.env.NEXT_PUBLIC_ENABLE_DEVTOOLS === 'true' && (
        <Suspense fallback={null}>
          <ReactQueryDevtools initialIsOpen={false} />
        </Suspense>
      )}
    </CoreProviders>
  );
}
