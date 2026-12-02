import { useAccessToken } from '@client/app/hooks/useAccessToken';
import { IUserDocument } from '@bike4mind/common';
import React, { ReactNode, useCallback, useEffect, useMemo, useRef } from 'react';
import { create } from 'zustand';
import { useShallow } from 'zustand/react/shallow';
import { userIsCustomer, userIsDeveloper } from '../utils/user';
import { api, isPublicPath, getAxiosErrorStatus } from '@client/app/contexts/ApiContext';
import { buildLoginRedirectUrl } from '@client/app/utils/authRedirect';
import { setFunnelSyntheticUser } from '@client/app/utils/funnelEvents';
import { setSignedInUserId } from '@client/app/utils/identityScopedStorage';
import ExpiredSession from '../components/ExpiredSession';
import { useSubscribeCollection } from '../utils/react-query';
import { useGetIdentify } from '@client/app/hooks/data/user';
import { setDeletionGuardUser } from '@client/app/utils/accountDeletionInterceptor';
import { persist, PersistStorage, StorageValue } from 'zustand/middleware';
import { toast } from 'sonner';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';

/**
 * Decode the `tokenVersion` claim from a JWT access token without verifying
 * the signature (client-side only). Returns null only when the token is
 * absent or malformed. A present-but-legacy token (no version claim) returns
 * null too, distinguishable from "no token" only by the caller checking
 * whether a token exists. Every server-side surface (auth.ts, refreshToken.ts,
 * websocket connect.ts) normalizes an absent version to 0 and rejects a
 * legacy token once the user's version is bumped - callers here must do the
 * same rather than exempting legacy tokens from the graceful revoke below.
 */
function decodeTokenVersion(token: string | null): number | null {
  if (!token) return null;
  try {
    const parts = token.split('.');
    if (parts.length !== 3) return null;
    const base64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    const payload = JSON.parse(atob(base64)) as { tokenVersion?: unknown };
    return typeof payload.tokenVersion === 'number' ? payload.tokenVersion : null;
  } catch {
    return null;
  }
}

/**
 * Decode the `mfaPending` claim from a JWT access token without verifying the
 * signature (client-side only). This claim is the AUTHORITATIVE signal that a
 * session is still mid-MFA: it is embedded in the token, NOT on the
 * `/api/identify` user document (the server never sets `user.mfaPending`). The
 * gate must therefore read it from the token here rather than from the identify
 * response body. Returns false when the token is absent, malformed, or carries
 * no claim.
 */
function decodeMfaPending(token: string | null): boolean {
  if (!token) return false;
  try {
    const parts = token.split('.');
    if (parts.length !== 3) return false;
    const base64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    const payload = JSON.parse(atob(base64)) as { mfaPending?: unknown };
    return payload.mfaPending === true;
  } catch {
    return false;
  }
}

export interface UserContextProps {
  currentUser: IUserDocument | null;
  /** Explicit, latched hydration flag - flips true the first time a non-null
   *  user is written via setCurrentUser/refreshUser (i.e. from /api/identify,
   *  refreshUser, or a WebSocket push). Never persisted, never reset to false;
   *  a fresh page load starts false until the first real user write lands. */
  isHydrated: boolean;
  isAdmin: boolean;
  isBanned: boolean;
  isModerated: boolean;
  isDeveloper: boolean;
  isCustomer: boolean;
  setCurrentUser: (value: IUserDocument | null) => void;
  /** Bumped by each `fresh` refresh so UI keyed on it re-requests an image whose first load failed. */
  avatarVersion: number;
  refreshUser: (options?: { fresh?: boolean }) => Promise<void>;
}

export interface UserProviderProps {
  children: ReactNode;
}

// Helper to detect QuotaExceededError across browsers
// - Chrome/Safari/Edge: error.code === 22
// - Firefox: error.code === 1014 && error.name === 'NS_ERROR_DOM_QUOTA_REACHED'
// - Modern browsers: error.name === 'QuotaExceededError'
const isQuotaExceededError = (error: unknown): boolean => {
  if (!(error instanceof DOMException)) return false;
  return (
    error.name === 'QuotaExceededError' ||
    error.code === 22 ||
    (error.code === 1014 && error.name === 'NS_ERROR_DOM_QUOTA_REACHED')
  );
};

// Safe localStorage wrapper following tagCache.ts pattern
const safeUserStorage = {
  getItem: (name: string): string | null => {
    // SSR safety check (follows TranslationProvider.tsx pattern)
    if (typeof window === 'undefined') return null;
    try {
      return localStorage.getItem(name);
    } catch (error) {
      console.warn('👤 [UserContext] Failed to read from localStorage:', error);
      return null;
    }
  },
  setItem: (name: string, value: string): void => {
    if (typeof window === 'undefined') return;
    try {
      localStorage.setItem(name, value);
    } catch (error) {
      console.warn('👤 [UserContext] Failed to write to localStorage:', error);
      if (isQuotaExceededError(error)) {
        // Clear the key and retry (follows tagCache.ts pattern)
        try {
          localStorage.removeItem(name);
          localStorage.setItem(name, value);
        } catch {
          // Give up - app continues with memory-only state
          console.error('👤 [UserContext] localStorage quota exceeded, persistence disabled');
        }
      }
    }
  },
  removeItem: (name: string): void => {
    if (typeof window === 'undefined') return;
    try {
      localStorage.removeItem(name);
    } catch (error) {
      console.warn('👤 [UserContext] Failed to remove from localStorage:', error);
    }
  },
};

// Persist a slim subset of user fields for instant UI rendering on reload
// (~1KB vs potentially MB+). Hydration is tracked by the explicit `isHydrated`
// store flag, not by which fields are present here, so this pick is purely a
// storage-size decision.
//
// `tags` and `preferences` are both persisted so feature gates survive a hard
// refresh: `useGetIdentify` feeds the persisted user back into React Query as
// `initialData` with a 5-min `staleTime`, so `/api/identify` does NOT refetch
// on reload. Persisting `tags` keeps model-access gates (e.g. entitlement- and
// tag-scoped models in `useAccessibleModels`) resolving from the user's real
// tags on reload rather than an empty set; without persisted `preferences`,
// experimental-feature gates render from admin defaults instead of the user's
// real value. Both are small.
type PersistedUserFields = Pick<
  IUserDocument,
  | 'id'
  | 'name'
  | 'email'
  | 'username'
  | 'photoUrl'
  | 'isAdmin'
  | 'adminPermissions'
  // Admin-role permissions, resolved server-side per request; persisted so the console gate holds on reload.
  | 'roleAdminPermissions'
  | 'level'
  | 'organizationId'
  | 'emailVerified'
  | 'showCreditsUsed'
  | 'currentCredits'
  | 'signupGrant'
  | 'preferences'
  | 'tags'
  // Persisted so first-run UX (e.g. suppressing "What's New" for brand-new accounts) survives a
  // page reload - otherwise createdAt is undefined after rehydrate and the grace window misfires.
  | 'createdAt'
  // P0-B abuse gate: persisted as a read-only mirror of the server-authoritative field so the
  // consent state is available instantly on rehydrate. The router `beforeLoad` consent guard
  // additionally defers on `!isHydrated` (see shouldRedirectToConsent), so a session that predates
  // this field being persisted still won't flash the /accept-policies interstitial on hard reload -
  // it waits for /api/identify to land the grandfathered value.
  | 'aupAcceptedVersion'
  // Persisted so a reload knows the account is deletion-pending before any request fires, and so
  // shows only the cancel screen instead of booting the app into the server's 403s.
  | 'deletion'
>;

/**
 * Only the auth-resolved responses (identify, refresh, the self profile) carry `roleAdminPermissions`;
 * a profile-update response or a realtime push of the same user does not. Keep the last resolved value
 * across those, so a delegate whose access comes from roles is not locked out of the admin console
 * until the next identify.
 */
export const carryRoleAdminPermissions = (
  previous: IUserDocument | null,
  next: IUserDocument | null
): IUserDocument | null => {
  if (!next || next.roleAdminPermissions !== undefined) return next;
  if (!previous || previous.id !== next.id || previous.roleAdminPermissions === undefined) return next;
  return { ...next, roleAdminPermissions: previous.roleAdminPermissions };
};

const pickPersistedFields = (user: IUserDocument | null): PersistedUserFields | null => {
  if (!user) return null;
  return {
    id: user.id,
    name: user.name,
    email: user.email,
    username: user.username,
    photoUrl: user.photoUrl,
    isAdmin: user.isAdmin,
    adminPermissions: user.adminPermissions,
    roleAdminPermissions: user.roleAdminPermissions,
    level: user.level,
    organizationId: user.organizationId,
    emailVerified: user.emailVerified,
    showCreditsUsed: user.showCreditsUsed,
    currentCredits: user.currentCredits,
    signupGrant: user.signupGrant,
    preferences: user.preferences,
    tags: user.tags,
    createdAt: user.createdAt,
    aupAcceptedVersion: user.aupAcceptedVersion,
    deletion: user.deletion,
  };
};

// Type for the partialized state that gets persisted
type PersistedState = { currentUser: PersistedUserFields | null };

// Custom storage adapter with error handling
const userContextStorage: PersistStorage<PersistedState> = {
  getItem: (name: string): StorageValue<PersistedState> | null => {
    const value = safeUserStorage.getItem(name);
    if (!value) return null;
    try {
      return JSON.parse(value);
    } catch {
      console.warn('👤 [UserContext] Failed to parse stored data, clearing');
      safeUserStorage.removeItem(name);
      return null;
    }
  },
  setItem: (name: string, value: StorageValue<PersistedState>): void => {
    safeUserStorage.setItem(name, JSON.stringify(value));
  },
  removeItem: (name: string): void => {
    safeUserStorage.removeItem(name);
  },
};

/**
 * Persist migration. Versions <2 persisted `currentUser` without `preferences`
 * (it was excluded from pickPersistedFields). Drop the stale stub so a fresh
 * /api/identify repopulates the full user - including preferences - and feature
 * gates hydrate from correct data. `undefined < 2` is false in JS, so the
 * version is coalesced before comparing. Exported for unit testing.
 */
export const migrateUserContext = (persistedState: unknown, version: number | undefined): UserContextProps => {
  if ((version ?? 0) < 2) {
    const state = persistedState as Record<string, unknown> | null;
    return { ...(state ?? {}), currentUser: null } as UserContextProps;
  }
  return persistedState as UserContextProps;
};

/** Single-flight guard for refreshUser's imperative /api/identify call (see refreshUser
 *  below). Module-scoped so it is shared across all callers, mirroring probeInFlight in
 *  sessionBootstrap.ts. */
let refreshUserInFlight: Promise<void> | null = null;

export const useUser = create<UserContextProps>()(
  persist(
    (set, get) => ({
      currentUser: null,
      isHydrated: false,
      isAdmin: false,
      isBanned: false,
      isModerated: false,
      isDeveloper: false,
      isCustomer: false,
      avatarVersion: 0,
      setCurrentUser: (nextUser: IUserDocument | null) => {
        const currentUser = carryRoleAdminPermissions(get().currentUser, nextUser);
        set({
          currentUser,
          // Latch isHydrated on the first non-null user. zustand's `set` merges,
          // so omitting the key when currentUser is null preserves the latch.
          ...(currentUser ? { isHydrated: true } : {}),
          isAdmin: !!currentUser?.isAdmin,
          isBanned: !!currentUser?.isBanned,
          isModerated: !!currentUser?.isModerated,
          isDeveloper: userIsDeveloper(currentUser),
          isCustomer: userIsCustomer(currentUser),
        });
      },
      refreshUser: async options => {
        // Single-flight: unlike probeIdentity (sessionBootstrap.ts) this imperative
        // /api/identify call had no dedup, so an effect that re-runs each render could fire
        // one identify per render. Concurrent callers share the one in-flight request; the
        // guard clears on settle so a later, genuinely-new refresh still runs.
        if (refreshUserInFlight) {
          if (!options?.fresh) return refreshUserInFlight;
          // A post-mutation refresh must start after any pre-mutation read settles.
          await refreshUserInFlight;
          await get().refreshUser();
          set(state => ({ avatarVersion: state.avatarVersion + 1 }));
          return;
        }
        refreshUserInFlight = (async () => {
          try {
            // 10s bound matches the two sibling single-flight guards (refreshPromise in
            // ApiContext, probeInFlight in sessionBootstrap): without it a hung identify
            // request would never settle, the finally below would never run, and every later
            // refreshUser() would return the same never-resolving promise for the tab's life.
            const response = await api.get<{ user: IUserDocument }>('/api/identify', { timeout: 10000 });
            set({
              currentUser: response.data.user,
              isHydrated: true,
              isAdmin: !!response.data.user?.isAdmin,
              isBanned: !!response.data.user?.isBanned,
              isModerated: !!response.data.user?.isModerated,
              isDeveloper: userIsDeveloper(response.data.user),
              isCustomer: userIsCustomer(response.data.user),
              ...(options?.fresh ? { avatarVersion: get().avatarVersion + 1 } : {}),
            });
          } catch (error) {
            console.error('Error refreshing user:', error);
          } finally {
            refreshUserInFlight = null;
          }
        })();
        return refreshUserInFlight;
      },
    }),
    {
      name: 'user-context',
      version: 2, // v2: persisted currentUser now includes `preferences`
      storage: userContextStorage,
      migrate: migrateUserContext,
      partialize: state => ({ currentUser: pickPersistedFields(state.currentUser) }),
    }
  )
);

// Keeps synthetic test personas out of client funnel events (funnelEvents.ts).
useUser.subscribe(state => setFunnelSyntheticUser(!!state.currentUser?.isSynthetic));

setSignedInUserId(useUser.getState().currentUser?.id);
useUser.subscribe(state => setSignedInUserId(state.currentUser?.id));

// The api request guard (accountDeletionInterceptor.ts) reads this; seeded from the rehydrated user.
setDeletionGuardUser(useUser.getState().currentUser);
useUser.subscribe(state => setDeletionGuardUser(state.currentUser));

/**
 * Decide whether a real-time `users` update should force a graceful sign-out
 * (the JWT kill switch): true when the user's DB tokenVersion has advanced
 * past the version embedded in this tab's access token. A legacy token (no
 * embedded version) normalizes to 0, matching every server-side surface
 * (auth.ts, refreshToken.ts, websocket connect.ts) - it must NOT be exempted,
 * or a bumped user keeps a legacy session that 401s on every request with no
 * graceful sign-out. Returns false when there is no access token at all (a
 * logged-out tab has nothing to revoke).
 */
export function shouldRevokeForTokenVersion(params: {
  accessToken: string | null;
  userTokenVersion: unknown;
}): boolean {
  if (!params.accessToken) return false;
  if (typeof params.userTokenVersion !== 'number') return false;
  const effectiveVersion = decodeTokenVersion(params.accessToken) ?? 0;
  return params.userTokenVersion > effectiveVersion;
}

/**
 * Pure decision for UserProvider's /api/identify bootstrap effect. Extracted so the
 * load-bearing mfaPending gate and the cross-tab rehydrate guard are
 * unit-testable without rendering the heavily-wired UserProvider.
 *
 * - local mfaPending (this tab is mid-MFA) -> skip; the MFA modal owns the flow.
 * - identify 429 (rate limited) -> skip; a rate-limit blip says nothing about session
 *   validity, and clearing the user bounces a perfectly valid session to /login (see
 *   RestrictedPage). The identify limit is shared across a user's tabs, so a WS-reconnect /
 *   focus-probe flap can exhaust it without the session being bad.
 * - identify error (non-429) -> clear the user.
 * - identify success but NO live token -> clear the user. `useGetIdentify` retains
 *   its last success in cache after the token is cleared (MFA cancelled / logout),
 *   so without this a stale cache would log the user in with no valid token.
 * - identify success + token still carries the mfaPending claim -> restore the flag,
 *   don't populate currentUser (cross-tab rehydrate where the in-memory flag was
 *   lost; the claim is read from the JWT, the authoritative source).
 * - identify success + verified token -> set the user.
 */
export type IdentifyEffectAction = 'skip' | 'setMfaPending' | 'setUser' | 'clearUser';

export function resolveIdentifyEffect(params: {
  mfaPending: boolean;
  hasToken: boolean;
  isSuccess: boolean;
  isError: boolean;
  /** HTTP status of the identify error, when isError. A 429 is transient (rate limit) and
   *  must NOT clear the user; any other error still does. */
  errorStatus?: number;
  tokenMfaPending?: boolean;
}): IdentifyEffectAction {
  if (params.mfaPending) return 'skip';
  if (params.isError) return params.errorStatus === 429 ? 'skip' : 'clearUser';
  if (!params.isSuccess) return 'skip';
  // identify resolved, but tokens were cleared (MFA cancel / logout) - a stale
  // success cache must never promote to a logged-in state without a live token.
  if (!params.hasToken) return 'clearUser';
  if (params.tokenMfaPending) return 'setMfaPending';
  return 'setUser';
}

/**
 * Whether identify's access token may be written into the token store.
 *
 * Only when we hold none. /api/identify never mints; it only echoes back the bearer token the
 * request carried, so for a browser this value is a copy of what we already have - and
 * `identity.data` is a CACHED react-query payload that can be several rotations old.
 *
 * The identify effect re-runs on every accessToken change, so writing unconditionally means each
 * freshly rotated token is immediately overwritten by the older one captured in the cache. The
 * store lands back on an expired credential, the next request 401s on a session that just
 * refreshed successfully, and the 401 interceptor reads that as "the freshly minted token was
 * rejected" and signs the user out - the "logged out every ~30 minutes despite activity" report.
 *
 * Rotations have exactly one writer: refreshCoordinator. This is the guard that keeps it that way.
 */
export const shouldAdoptIdentifyToken = (heldToken: string | null | undefined): boolean => !heldToken;

/**
 * Merge a `users` WebSocket push onto the existing store user.
 *
 * A push is a projection of the stored document, so a field never written to that document is
 * absent from the push rather than null, and a replace would drop every such field from the
 * store. Merge so the store never loses a field the push simply did not carry: pushed fields win,
 * everything else survives. A schema `default` is written at save time, so defaulted fields
 * normally arrive; one with no default, like `platformEmailAddress`, does not.
 *
 * The server additionally strips the secret fields (USER_SECRET_FIELDS and the secret sub-paths of
 * the integration objects) from `users` pushes (see resolveFieldLimits), which merging preserves as well.
 *
 * `existing` may be null (no user yet), in which case the pushed document is adopted as-is.
 * Exported for unit testing.
 */
export const applyUserPush = (existing: IUserDocument | null, pushed: IUserDocument): IUserDocument =>
  ({ ...(existing ?? {}), ...pushed }) as IUserDocument;

// The ref guard re-arms whenever the user briefly reads as not needing a reconnect (cleared, then
// re-identified), so a fixed id makes a repeat replace the visible toast instead of stacking on it.
export const ATLASSIAN_RECONNECT_TOAST_ID = 'atlassian-reconnect-required';

export function useAtlassianReconnectToast(status: string | undefined, t: TFunction) {
  const hasShownAtlassianReconnectToast = useRef(false);
  useEffect(() => {
    const needsReconnect = status === 'needs_reconnect';
    if (needsReconnect && !hasShownAtlassianReconnectToast.current) {
      hasShownAtlassianReconnectToast.current = true;
      toast.error(t('integrations.atlassian.reconnect_required'), {
        id: ATLASSIAN_RECONNECT_TOAST_ID,
        duration: 10000,
        action: {
          label: 'Reconnect',
          onClick: () => {
            window.location.href = '/profile?tab=integrations';
          },
        },
      });
    } else if (!needsReconnect) {
      hasShownAtlassianReconnectToast.current = false;
    }
  }, [status, t]);
}

/** Provides user data and operations to children via the zustand store. */
export const UserProvider: React.FC<UserProviderProps> = ({ children }) => {
  const [userId, setCurrentUser] = useUser(useShallow(s => [s.currentUser?.id, s.setCurrentUser, s.refreshUser]));
  const [setAccessToken, expired, accessToken, mfaPending, setMfaPending] = useAccessToken(
    useShallow(s => [s.setAccessToken, s.expired, s.accessToken, s.mfaPending, s.setMfaPending])
  );
  const identity = useGetIdentify();
  const { t } = useTranslation();

  // Real-time subscription updates instead of periodic polling

  // Subscribe to changes in the 'users' collection in the database
  useSubscribeCollection<IUserDocument>(
    'users',
    useMemo(() => (userId ? { _id: userId } : null), [userId]),
    useCallback(
      (_type: string, data: IUserDocument) => {
        if (data && data.id === userId) {
          try {
            // Merge, never replace: see applyUserPush for why a push can omit fields the store
            // already has. Tradeoff: a field cleared server-side but absent from the push keeps
            // its stale value until the next refreshUser()/identify.
            setCurrentUser(applyUserPush(useUser.getState().currentUser, data));
            // Real-time kill switch: if the user's tokenVersion has advanced
            // past the version embedded in this tab's access token, the session
            // was revoked server-side (password reset / MFA change / unlink) -
            // drop the token and force re-auth. See shouldRevokeForTokenVersion
            // for why a legacy (version-less) token is NOT exempted.
            // Read at push time rather than captured: an accessToken dependency would re-create this
            // callback on every refresh and resubscribe the users collection each time.
            const currentToken = useAccessToken.getState().accessToken;
            if (shouldRevokeForTokenVersion({ accessToken: currentToken, userTokenVersion: data.tokenVersion })) {
              // Session revoked server-side. markSessionRevoked() clears every token
              // (including the impersonation return tokens, so an admin's stashed return
              // credential can't survive a hard revocation) and stamps expiredReason:
              // 'revoked'. Redirect to /login with the session_revoked message so this tab -
              // and background tabs via the cross-tab listener - explain the forced sign-out
              // instead of dropping the user on a bare /login. setCurrentUser(null) is not
              // redundant: the redirect below is guarded by isPublicPath, so on a public
              // page it's skipped and this is what clears the user. Note: this subscription
              // is keyed on the (possibly impersonated) currentUser.id, so if an impersonated
              // user revokes themselves the admin's stashed return token is dropped too, ending
              // "Return to Admin". That's accepted for now (safe over sorry); distinguishing
              // "impersonated user self-revoked" from "admin's own session revoked" is a future
              // enhancement.
              useAccessToken.getState().markSessionRevoked();
              setCurrentUser(null);
              if (!isPublicPath(window.location.pathname)) {
                window.location.replace(buildLoginRedirectUrl('session_revoked', window.location));
              }
            }
          } catch (error) {
            console.error('Error updating user data:', error);
          }
        }
      },
      [setCurrentUser, userId]
    ),
    { fetchInitialData: true }
  );

  // Fetch the current user's data and access token when the component mounts.
  // Skip when tokens are mfaPending - /api/identify succeeds with mfaPending
  // tokens but the session isn't fully authenticated yet. Setting currentUser
  // here would trigger redirects that unmount the MFA modal.
  useEffect(() => {
    const action = resolveIdentifyEffect({
      mfaPending,
      hasToken: !!accessToken,
      isSuccess: identity.isSuccess,
      isError: identity.isError,
      errorStatus: getAxiosErrorStatus(identity.error),
      tokenMfaPending: decodeMfaPending(accessToken),
    });
    switch (action) {
      case 'setMfaPending':
        // Cross-tab: a tab opened mid-MFA rehydrated mfaPending tokens with mfaPending:false
        // (the flag isn't persisted). The token's mfaPending JWT claim is authoritative.
        setMfaPending(true);
        break;
      case 'setUser':
        if (identity.data) {
          setCurrentUser(identity.data.user);
          // Never let a cached identify payload downgrade a live credential - see
          // shouldAdoptIdentifyToken for why this guard exists.
          if (shouldAdoptIdentifyToken(accessToken)) {
            setAccessToken(identity.data.accessToken);
          }
        }
        break;
      case 'clearUser':
        setCurrentUser(null);
        break;
      case 'skip':
        break;
    }
  }, [
    identity.isSuccess,
    identity.isError,
    identity.error,
    identity.data,
    setCurrentUser,
    setAccessToken,
    mfaPending,
    setMfaPending,
    accessToken,
  ]);

  const currentUser = useUser(s => s.currentUser);
  useAtlassianReconnectToast(currentUser?.atlassianConnect?.status, t);

  // Render children immediately with cached user data from localStorage
  // Fresh data is fetched in background and updates seamlessly when available
  return (
    <div className="user-provider-container">
      {children}
      {expired && accessToken && <ExpiredSession />}
    </div>
  );
};
