import { del } from 'idb-keyval';
import { dexie } from './dexie';
import { tagCacheManager } from './tagCache';
import { FIRST_SIGNUP_SESSION_KEY } from './firstSignupSession';
import { MFA_ENROLLMENT_HINT_KEY } from './mfaEnrollmentHint';
import { isPrecacheName } from '../swRoutes';
import { canRemoveActiveDraftStorage } from './legacyDraftRecovery';
import {
  CHAT_INPUT_DRAFTS_STORAGE_KEY,
  JUPYTER_CONFIG_STORAGE_KEY,
  runIdentityResetHooks,
} from './identityScopedStorage';
import { premiumLocalStorageKeyPrefixes } from '../premium-generated/premiumLocalStorageKeys.generated';

/**
 * User-specific localStorage keys that must be removed on identity change.
 * 'access-token-storage' is handled upstream by resetTokens() which persists nulled state.
 * 'user-context' is also nulled upstream by setCurrentUser(null), but we remove the key
 * entirely as defense-in-depth for paths where setCurrentUser isn't called (e.g. session expiry).
 */
const USER_SPECIFIC_LS_KEYS = [
  FIRST_SIGNUP_SESSION_KEY,
  'layout-control',
  'artifacts',
  'artifact_versions',
  'user-context',
  // Zustand-persisted Help Assistant transcript (app/hooks/useHelpChat.ts, persist name
  // 'help-chat'). Holds the last 50 messages, so leaving it behind carried one identity's
  // conversation into the next session on a shared browser.
  'help-chat',
  // LLMContext's persisted store ('llm-settings'). It holds the picked text model, so leaving it
  // behind handed the previous identity's model (often the priciest one) to the next account on
  // the same browser, which a fresh account then billed until access checks swapped it out.
  'llm-settings',
  // MFAEnforcementWrapper's "this user is enrolled" hint (mfaEnrollmentHint.ts). It is keyed to a
  // user id, so a stale one is already ignored for another account; removing it is hygiene.
  MFA_ENROLLMENT_HINT_KEY,
  JUPYTER_CONFIG_STORAGE_KEY,
];

/**
 * Clears all client-side persistence layers (IndexedDB + localStorage).
 * Must be called on every identity-change path: logout, login-as-user,
 * return-to-admin, session expiry, and login page mount.
 *
 * `sessionExpired` keeps unsent chat drafts: they record their owner, and the next sign-in drops
 * them unless the same user returns (useChatInput's claimDrafts).
 *
 * Failures are swallowed - cache clearing must never block logout.
 */
export async function clearClientCaches({ sessionExpired = false }: { sessionExpired?: boolean } = {}): Promise<void> {
  try {
    // Hooks first: a zustand persist store writes on every set, so resetting it after the key is
    // removed would put the key back.
    runIdentityResetHooks({ sessionExpired });
    USER_SPECIFIC_LS_KEYS.forEach(key => localStorage.removeItem(key));
    if (!sessionExpired && canRemoveActiveDraftStorage()) localStorage.removeItem(CHAT_INPUT_DRAFTS_STORAGE_KEY);
    removePremiumLocalStorageKeys();

    await Promise.all([
      // React Query IndexedDB persistence (idb-keyval)
      del('reactQuery'),
      // Dexie: atomically close connection + delete entire database.
      // Safer than table-by-table clearing which can partially fail or be
      // re-populated by in-flight WebSocket messages during the async gap.
      // Dexie auto-reopens with fresh schema on next table access after login.
      dexie.delete(),
      // NotebookTagCache (custom IndexedDB - clear all users since userId unavailable at logout)
      tagCacheManager.clearAllCaches(),
      clearRuntimeCacheStorage(),
    ]);
  } catch (error) {
    console.warn('Failed to clear client caches:', error);
  }
}

/**
 * Removes every localStorage key a premium overlay has claimed via
 * `b4mContributions.localStorageKeyPrefixes` (see `PremiumLocalStorageKeyPrefixes`).
 *
 * Prefix matching rather than an allowlist because core cannot know the whole key:
 * an overlay's keys are typically user-scoped (`<prefix><userId>`), so the set is
 * open-ended and only the overlay can name its shape. This runs here, in core's
 * identity-change teardown, so it fires in EVERY tab that signs out - including one
 * that never loaded the overlay's routes and therefore never ran a line of its code.
 */
function removePremiumLocalStorageKeys(): void {
  if (premiumLocalStorageKeyPrefixes.length === 0) return;

  // Snapshot the keys first: Object.keys returns a plain array, whereas iterating
  // localStorage by index while removing entries re-indexes underneath and skips keys.
  Object.keys(localStorage)
    .filter(key => premiumLocalStorageKeyPrefixes.some(prefix => key.startsWith(prefix)))
    .forEach(key => localStorage.removeItem(key));
}

/** Deletes the service worker's runtime caches; the precache holds only build assets and is kept. */
async function clearRuntimeCacheStorage(): Promise<void> {
  if (typeof caches === 'undefined') return;
  const names = await caches.keys();
  await Promise.all(names.filter(name => !isPrecacheName(name)).map(name => caches.delete(name)));
}
