import {
  DEFAULT_PROMPT_CACHE_TTL,
  DEFAULT_TEXT_SIZE,
  IAdminSettings,
  IUserPreferences,
  redactSettingSecretsForBroadcast,
  type AdminSettingDoc,
  type PromptCacheTtl,
  type TextSize,
} from '@bike4mind/common';
import { useShallow } from 'zustand/react/shallow';
import { useQueryClient } from '@tanstack/react-query';
import { isAxiosError, isCancel } from 'axios';
import { toast } from 'sonner';
import React, {
  createContext,
  PropsWithChildren,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { updateAllQueryData, useSubscribeCollection } from '../utils/react-query';
import { useUser } from './UserContext';
import { updateUserToServer } from '../utils/userAPICalls';
import { useLanguage } from './TranslationProvider';
import { useSettingsFromServer } from '../hooks/data/settings';
import { handleModelListRevisionSetting, watchModelListArrivals } from '../hooks/data/modelListRevision';
import { handleModelAccessRevisionSetting, watchModelAccessArrivals } from '../hooks/data/modelAccessRevision';

export type ExperimentalFeature =
  | 'enableMementos'
  | 'enableMementosV2'
  | 'enableArtifacts'
  | 'enableOllama'
  | 'enableAgents'
  | 'enableResearchMode'
  | 'enableDeepResearch'
  | 'enableRapidReply'
  | 'enableResearchEngine'
  | 'enableLattice'
  | 'enableBriefcase'
  | 'enableHearth'
  // Layer-1 gate for the Agent-mode composer toggle.
  // Hides the entire feature surface until parity ships. Default false for everyone.
  | 'agentMode';

export interface UserSettings {
  showDebug: boolean;
  showHelp: boolean;
  maxVisibleLines: number;
  autoCollapseContent: boolean;
  serverSettings: IAdminSettings[];
  enableAutoScroll: boolean;
  scrollbarWidth: number;
  experimentalFeatures: {
    [K in ExperimentalFeature]: boolean;
  };
  contextTelemetryLevel: 'none' | 'basic' | 'enhanced';
  rechartsDisplayMode: 'inline' | 'artifact';
  toolsCatalogCollapsed: boolean;
  /** Layer-2 Agent-mode preference. Default `'off'` per `IUserPreferences`. */
  agentModeDefault: 'off' | 'auto' | 'on';
  showFunTools: boolean;
  showSplashCards: boolean;
  desktopPromoDismissed: boolean;
  /** Prompt-cache lifetime for chats that have not picked their own. */
  promptCacheTtl: PromptCacheTtl;
  /** Whole-UI text size percentage; applied by TextSizeSync. */
  textSize: TextSize;
}

/** What a preference save reports back beyond the stored preferences. */
export interface PreferencesSaveResult {
  /** Present when the save ran the telemetry opt-out deletion; `verified` is false when data may remain. */
  telemetryDeletion?: { verified: boolean; remainingCount?: number };
}

export interface UpdatePreferencesOptions {
  /** Run the telemetry opt-out deletion with this save even when the level is already `none`. */
  rerunTelemetryDeletion?: boolean;
}

interface UserSettingsContextProps {
  settings: UserSettings;
  /**
   * Update local state optimistically and persist to the server. Single source of truth.
   * Resolves with what the server reported, or undefined when the write did not land.
   */
  updatePreferences: (
    diff: Partial<IUserPreferences>,
    options?: UpdatePreferencesOptions
  ) => Promise<PreferencesSaveResult | undefined>;
  /** True once a user record has been written into the UserContext store (from
   *  /api/identify, refreshUser, or a WebSocket push). Backed by an explicit,
   *  latched store flag - never derived from field presence. Consumers that
   *  branch on `settings` (e.g. feature gates) wait for this so they don't
   *  render a default-driven UI before the real values land. */
  isHydrated: boolean;
  /** Raw experimental feature preferences from the server (only keys the user has
   *  explicitly set are present - absent keys mean "use admin default"). */
  rawExperimentalPreferences: Partial<Record<ExperimentalFeature, boolean>>;
}

const UserSettingsContext = createContext<UserSettingsContextProps>({} as UserSettingsContextProps);

const defaultSettings: UserSettings = {
  showDebug: false,
  showHelp: false,
  serverSettings: [],
  maxVisibleLines: 25,
  autoCollapseContent: true,
  enableAutoScroll: true,
  scrollbarWidth: 10,
  experimentalFeatures: {
    enableMementos: false,
    enableMementosV2: false,
    enableArtifacts: false,
    enableOllama: false,
    enableAgents: false,
    enableResearchMode: false,
    enableDeepResearch: false,
    enableRapidReply: false,
    enableResearchEngine: false,
    enableLattice: false,
    enableHearth: false,
    enableBriefcase: false,
    agentMode: false,
  },
  contextTelemetryLevel: 'basic',
  rechartsDisplayMode: 'inline',
  toolsCatalogCollapsed: false,
  agentModeDefault: 'off',
  showFunTools: false,
  showSplashCards: false,
  desktopPromoDismissed: false,
  promptCacheTtl: DEFAULT_PROMPT_CACHE_TTL,
  textSize: DEFAULT_TEXT_SIZE,
};

// One id for every settings-write failure - preferences AND language - so a burst of failures
// collapses into a single toast instead of stacking one per key. Sharing it across both paths is
// deliberate: the user only needs to know a save failed, not how many did.
const SETTINGS_WRITE_TOAST_ID = 'settings-write-failed';

/**
 * Whether a failed preferences write is worth telling the user about.
 *
 * A cancel is user-initiated. For 401s the question is not which interceptor branch ran but
 * where the user ends up: the two teardown branches leave via a full-page redirect, so a toast
 * there is destroyed with the page anyway, while the two that keep the user on a working page
 * (a transient refresh-endpoint failure during a deploy, and a retry that 401'd again) are
 * exactly the silent data loss this module exists to surface. So only the mid-MFA 401 is
 * silenced - it is expected during login and no settings surface is mounted then (#804).
 * See ApiContext's response interceptor.
 */
function shouldNotifyWriteFailure(error: unknown): boolean {
  if (isCancel(error)) return false;
  if (isAxiosError(error)) {
    if (error.code === 'ERR_CANCELED') return false;
    const data = error.response?.data as { mfaPending?: unknown } | undefined;
    if (error.response?.status === 401 && data?.mfaPending === true) return false;
  }
  return true;
}

// Statuses where the handler's own `error` string describes a rejected VALUE, so it is written
// for the user (a rejected preference names its field). Everything else - notably the 5xx
// catch-all in server/middlewares/errorHandler.ts, which sets `error: errorObj.message` from
// whatever was thrown - can carry raw exception text naming hosts, collections or indexes.
const USER_FACING_ERROR_STATUSES = new Set([400, 409, 422]);

/**
 * The server's own message when it sent a usable one (a rejected preference value says which
 * field it rejected), otherwise the caller's generic line.
 *
 * Gated on status rather than trusting `data.error` outright: the same field carries curated
 * text on a validation reject and raw exception text on an unmapped 5xx, and the latter is
 * both internal-detail disclosure and useless to the user.
 */
function writeFailureMessage(error: unknown, fallback: string): string {
  if (isAxiosError(error)) {
    const status = error.response?.status;
    if (status !== undefined && USER_FACING_ERROR_STATUSES.has(status)) {
      const serverError = (error.response?.data as { error?: unknown } | undefined)?.error;
      if (typeof serverError === 'string' && serverError.trim()) return serverError;
    }
  }
  return fallback;
}

/**
 * Persist a preferences write and make a failure visible instead of console-only.
 *
 * Callers apply their optimistic update first, so a rejected write leaves the UI showing a
 * value the server does not have - which is why `rollback` runs on every failure, not just
 * the ones we toast. Callers guard their own rollback against clobbering a newer write.
 */
async function persistPreferences(
  userId: string,
  preferences: IUserPreferences,
  {
    logLabel,
    fallbackMessage,
    rollback,
    rerunTelemetryDeletion,
  }: { logLabel: string; fallbackMessage: string; rollback: () => void; rerunTelemetryDeletion?: boolean }
): Promise<PreferencesSaveResult | undefined> {
  try {
    const saved = (await updateUserToServer(userId, {
      preferences,
      ...(rerunTelemetryDeletion && { rerunTelemetryDeletion: true }),
    })) as PreferencesSaveResult | null | undefined;
    return { telemetryDeletion: saved?.telemetryDeletion };
  } catch (error) {
    // The console stays the only place the two write paths are told apart, so keep them named.
    console.warn(`[UserSettings] Failed to write ${logLabel} to server`, error);
    // The write did not land, so undo the optimistic value whether or not we say so.
    rollback();
    if (shouldNotifyWriteFailure(error)) {
      toast.error(writeFailureMessage(error, fallbackMessage), { id: SETTINGS_WRITE_TOAST_ID });
    }
    return undefined;
  }
}

/** Scalar keys shared between IUserPreferences and UserSettings. */
const SCALAR_PREF_KEYS = [
  'showDebug',
  'showHelp',
  'maxVisibleLines',
  'autoCollapseContent',
  'enableAutoScroll',
  'scrollbarWidth',
  'contextTelemetryLevel',
  'rechartsDisplayMode',
  'toolsCatalogCollapsed',
  'agentModeDefault',
  'showFunTools',
  'showSplashCards',
  'desktopPromoDismissed',
  'promptCacheTtl',
  'textSize',
] as const;

/** Apply server preferences on top of defaults. Non-null server values win. */
function mergeServerPreferences(prefs: IUserPreferences | null | undefined): UserSettings {
  if (!prefs) return defaultSettings;

  const merged: UserSettings = { ...defaultSettings };

  // Copy scalar fields where server has a non-null value
  for (const key of SCALAR_PREF_KEYS) {
    if (prefs[key] != null) {
      Object.assign(merged, { [key]: prefs[key] });
    }
  }

  // Merge experimental features with defaults as fallback
  if (prefs.experimentalFeatures) {
    merged.experimentalFeatures = {
      ...defaultSettings.experimentalFeatures,
      ...(prefs.experimentalFeatures as Partial<Record<ExperimentalFeature, boolean>>),
    };
  }

  return merged;
}

type ScalarPrefKey = (typeof SCALAR_PREF_KEYS)[number];

/** Per scalar key: the latest value written while its save is in flight, and that write's sequence number. */
type PendingWrites = Map<ScalarPrefKey, { value: IUserPreferences[ScalarPrefKey]; seq: number }>;

function pendingValues(pending: PendingWrites): Partial<IUserPreferences> {
  return Object.fromEntries([...pending].map(([key, entry]) => [key, entry.value]));
}

/** Settings with every in-flight scalar write laid over them, so a server value cannot replace a newer pick. */
function withPendingWrites(settings: UserSettings, pending: PendingWrites): UserSettings {
  return Object.assign({ ...settings }, pendingValues(pending));
}

export const UserSettingsProvider: React.FC<PropsWithChildren<{}>> = ({ children }) => {
  const queryClient = useQueryClient();

  // Local settings state - defaults until server preferences arrive
  const [settings, setSettings] = useState<UserSettings>(defaultSettings);

  const currentUser = useUser(s => s.currentUser);
  // Hydration is tracked by an explicit, latched flag in the UserContext store
  // (flipped on the first real user write). Reading it here keeps the gate's
  // loading signal decoupled from which fields pickPersistedFields persists.
  const isHydrated = useUser(s => s.isHydrated);
  const [currentLanguage, setLanguage] = useLanguage(useShallow(s => [s.language, s.setLanguage]));

  // Track the last server preferences we applied via value comparison.
  // Reference comparison (`!==`) would fire on every WebSocket update since each
  // update creates a new object ref, even when contents are identical.
  const serverPreferences = currentUser?.preferences;
  const serverPreferencesKey = serverPreferences ? JSON.stringify(serverPreferences) : '';

  // Raw experimental feature preferences - only keys the user has explicitly set.
  // Maintained as state (not useMemo) so optimistic writes via updatePreferences take
  // effect immediately, preventing toggle desync while the server write is in-flight.
  // Synced back from the server on each WebSocket-confirmed change via rawExpKey.
  const rawExpKey = JSON.stringify(currentUser?.preferences?.experimentalFeatures ?? {});
  const [rawExperimentalPreferences, setRawExperimentalPreferences] = useState<
    Partial<Record<ExperimentalFeature, boolean>>
  >({});

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setRawExperimentalPreferences(
      (currentUser?.preferences?.experimentalFeatures as Partial<Record<ExperimentalFeature, boolean>>) ?? {}
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rawExpKey]);

  // Fold admin settings into local state
  const { data: serverSettingsData } = useSettingsFromServer();
  // Only hash settingName+settingValue - exclude WebSocket metadata fields (cachedUpdate,
  // updatedAt, __v, _id) so that a WebSocket push of unchanged values doesn't retrigger
  // the effect.  updateSingleQueryDataFast stamps cachedUpdate: Date.now() on every push,
  // making a full JSON.stringify always produce a different key even when values are identical.
  const serverSettingsKey = serverSettingsData
    ? JSON.stringify(serverSettingsData.map(s => ({ n: s.settingName, v: s.settingValue })))
    : '';

  // In-flight scalar writes, laid over every server value applied below: an echo of an OLDER
  // write can land while a newer one for the same key is pending (see updatePreferences).
  const pendingWritesRef = useRef<PendingWrites>(new Map());
  const writeSeqRef = useRef(0);

  // Apply server preferences when content changes (not on every reference change).
  // An absent preferences object is a real state, not just "not loaded yet" - the model
  // defaults it to null - so it must reset the derived values rather than be skipped.
  // Skipping it would strand a failed write's optimistic value on screen for any user who
  // has never saved a preference. serverSettings comes from the admin effect below and is
  // carried over, since mergeServerPreferences only knows about preference-derived fields.
  useEffect(() => {
    setSettings(prev => ({
      ...withPendingWrites(mergeServerPreferences(serverPreferences), pendingWritesRef.current),
      serverSettings: prev.serverSettings,
    }));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [serverPreferencesKey]); // gate on content change, not object reference

  // Apply admin settings when content changes
  useEffect(() => {
    if (!serverSettingsData) return;
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setSettings(prev => ({ ...prev, serverSettings: serverSettingsData }));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [serverSettingsKey]); // gate on content change, not object reference

  // Single entry point: update local state optimistically, then persist to server
  const updatePreferences = useCallback(
    async (diff: Partial<IUserPreferences>, options?: UpdatePreferencesOptions) => {
      // Optimistic local update - apply diff to local settings immediately
      setSettings(prev => {
        const next = { ...prev };
        for (const key of SCALAR_PREF_KEYS) {
          if (key in diff && diff[key] != null) {
            Object.assign(next, { [key]: diff[key] });
          }
        }
        if (diff.experimentalFeatures) {
          next.experimentalFeatures = {
            ...prev.experimentalFeatures,
            ...(diff.experimentalFeatures as Partial<Record<ExperimentalFeature, boolean>>),
          };
        }
        return next;
      });
      // Also update rawExperimentalPreferences optimistically so isFeatureEnabled()
      // reflects the new value immediately (before the server echo arrives).
      if (diff.experimentalFeatures) {
        setRawExperimentalPreferences(prev => ({
          ...prev,
          ...(diff.experimentalFeatures as Partial<Record<ExperimentalFeature, boolean>>),
        }));
      }

      // Persist to server
      if (!currentUser?.id) return undefined;
      // Scalar keys are last-write-wins: this write is the pending one for each key it sets
      // until it settles, so an older echo cannot revert them and later writes carry them.
      // experimentalFeatures still races: same-tick toggles build from the same stale
      // currentUser.preferences, so the second write drops the first's key.
      //
      // The rollback below interacts with that race a second way: same-tick writes share a stale
      // snapshot, so if the FIRST succeeds and a LATER one fails, the later rollback passes its
      // reference guard (the store still holds its own object) and restores the shared pre-race
      // snapshot - dropping the first write's value from the store even though the server kept
      // it. Self-heals on the next server echo or reload. Fixing it properly means resolving the
      // clobber race above, not adding another guard here.
      const seq = ++writeSeqRef.current;
      const scalarKeys = SCALAR_PREF_KEYS.filter(key => diff[key] != null);
      for (const key of scalarKeys) pendingWritesRef.current.set(key, { value: diff[key], seq });
      // The keys whose latest write is this one; a key re-written since stays pending for that write.
      const releaseOwnKeys = () =>
        scalarKeys.filter(key => {
          if (pendingWritesRef.current.get(key)?.seq !== seq) return false;
          pendingWritesRef.current.delete(key);
          return true;
        });
      const fullPreferences = {
        ...currentUser.preferences,
        ...pendingValues(pendingWritesRef.current),
        ...diff,
        ...(diff.experimentalFeatures
          ? {
              experimentalFeatures: {
                ...currentUser.preferences?.experimentalFeatures,
                ...diff.experimentalFeatures,
              },
            }
          : {}),
      };
      // Write through to the store, not just the server: otherwise the stale value is persisted and
      // reseeded as identify initialData (5-min staleTime skips the refetch), reverting on reload when
      // the `users` socket is silent. See useGetIdentify initialData guard.
      const previousPreferences = currentUser.preferences;
      useUser.getState().setCurrentUser({ ...currentUser, preferences: fullPreferences });
      const result = await persistPreferences(currentUser.id, fullPreferences, {
        logLabel: 'preferences',
        fallbackMessage: 'Could not save your preference change. Please try again.',
        rerunTelemetryDeletion: options?.rerunTelemetryDeletion,
        rollback: () => {
          const released = releaseOwnKeys();
          const store = useUser.getState();
          // The store holds the very object this write set, so a different reference means a
          // newer write (or a server echo) landed after us and must not be undone.
          if (store.currentUser && store.currentUser.preferences === fullPreferences) {
            // Restore only preferences: other fields may have moved since (a credits push, say),
            // and reinstating the whole snapshot would revert those too.
            store.setCurrentUser({ ...store.currentUser, preferences: previousPreferences });
            // The restored snapshot predates any concurrent write that DID land (see the race
            // note above). identify is seeded from the store behind a 5-minute staleTime, so
            // without this the wrong value can be served - and re-persisted - until a socket
            // push happens to arrive. Ask for a reconcile instead of waiting for one.
            void queryClient.invalidateQueries({ queryKey: ['identify'] });
          }
          // When an echo moved the store, nothing above re-runs the server-apply effect, so the
          // failed pick would stay on screen: show what the store holds now.
          if (released.length === 0) return;
          setSettings(prev => ({
            ...withPendingWrites(
              mergeServerPreferences(useUser.getState().currentUser?.preferences),
              pendingWritesRef.current
            ),
            serverSettings: prev.serverSettings,
          }));
        },
      });
      if (!result) return undefined;
      const confirmed = releaseOwnKeys();
      const store = useUser.getState();
      const storedPreferences = store.currentUser?.preferences;
      // An older echo may have replaced the store's copy while this write was in flight. The
      // store seeds identify and the next write's payload, so put the saved value back.
      if (store.currentUser?.id === currentUser.id && confirmed.some(key => storedPreferences?.[key] !== diff[key])) {
        const saved: Partial<IUserPreferences> = Object.fromEntries(confirmed.map(key => [key, diff[key]]));
        store.setCurrentUser({ ...store.currentUser, preferences: { ...storedPreferences, ...saved } });
      }
      return result;
    },
    [currentUser, queryClient]
  );

  // --- Language preference: apply the server value on load and when it changes ---
  // Keyed on the server value only. Also depending on the local language re-ran this on every
  // pick, before the write-back below had updated the store, and snapped the UI back to the
  // old server value - which also suppressed the write, so the pick never reached the server.
  const serverLanguage = currentUser?.preferences?.language;
  const languageSyncedRef = useRef(false);
  useEffect(() => {
    if (!serverLanguage || serverLanguage === useLanguage.getState().language) return;
    languageSyncedRef.current = true;
    setLanguage(serverLanguage);
  }, [serverLanguage, setLanguage]);

  // --- Language preference: write back to server on change ---
  const prevLanguageRef = useRef(currentLanguage);
  useEffect(() => {
    const prev = prevLanguageRef.current;
    prevLanguageRef.current = currentLanguage;
    if (!currentUser?.id || currentLanguage === prev) return;
    // Don't sync if the change came from the server read above
    if (languageSyncedRef.current) {
      languageSyncedRef.current = false;
      return;
    }
    // TODO: route through updatePreferences to pick up experimentalFeatures deep-merge. Until
    // then this spread persists whatever experimentalFeatures currentUser held when the effect
    // ran, so an experimental toggle still in flight when the language changes is dropped from
    // the persisted set.
    const fullPreferences = { ...currentUser.preferences, language: currentLanguage };
    // Write through to the store as updatePreferences does: identify is reseeded from it on
    // reload, so a stale store language would bring the old value back.
    const previousPreferences = currentUser.preferences;
    useUser.getState().setCurrentUser({ ...currentUser, preferences: fullPreferences });
    void persistPreferences(currentUser.id, fullPreferences, {
      logLabel: 'language preference',
      fallbackMessage: 'Could not save your language preference. Please try again.',
      rollback: () => {
        // Skip if the user has since picked another language: theirs must win.
        if (useLanguage.getState().language !== currentLanguage) return;
        const store = useUser.getState();
        // Same reference guard as updatePreferences: a newer write or server echo must stand.
        if (store.currentUser && store.currentUser.preferences === fullPreferences) {
          store.setCurrentUser({ ...store.currentUser, preferences: previousPreferences });
        }
        // previousPreferences may be an earlier write's optimistic value, so always ask for a reconcile.
        void queryClient.invalidateQueries({ queryKey: ['identify'] });
        // Restore the visible language explicitly: a user with no saved server language has
        // nothing for the server-read effect to apply. The suppression flag keeps the
        // write-back effect from echoing the rollback to the server.
        languageSyncedRef.current = true;
        setLanguage(prev);
      },
    });
  }, [currentLanguage, currentUser, setLanguage, queryClient]);

  // One-time cleanup: remove stale localStorage keys from previous localStorage-based persistence
  useEffect(() => {
    const staleKeys = [
      'bike4mind-user-settings',
      'favoriteTags',
      'b4m-file-browser-viewMode',
      'opti-canvasser-session-id',
      'b4m-preferences-migrated',
    ];
    staleKeys.forEach(key => localStorage.removeItem(key));
  }, []);

  const adminSettingsCallback = useCallback(
    (type: string, data: IAdminSettings) => {
      const operation = type === 'delete' ? type : 'write';
      // A sensitive value arrives over the wire encrypted (or, pre-migration, plaintext) -
      // the fanout serializes the raw stored document. Mask it before it lands in the shared
      // ['adminsettings'] cache so a live cross-admin update never surfaces ciphertext or a
      // raw secret in the admin field. The broadcast redactor emits a bare mask with no
      // trailing characters (the browser cannot decrypt, so a last-4 derived here would be
      // the ciphertext tail - a wrong value an admin could mis-verify). /api/settings/fetch
      // remains the source of truth for the real last-4.
      const safe = redactSettingSecretsForBroadcast(data as unknown as AdminSettingDoc) as unknown as IAdminSettings;
      updateAllQueryData(queryClient, 'adminsettings', operation, safe);
      if (operation === 'write') {
        handleModelListRevisionSetting(queryClient, safe);
        handleModelAccessRevisionSetting(queryClient, safe);
      }
    },
    [queryClient]
  );

  useSubscribeCollection<IAdminSettings>(
    'adminsettings',
    useMemo(() => ({}), []),
    adminSettingsCallback
  );

  useEffect(() => watchModelListArrivals(queryClient), [queryClient]);
  useEffect(() => watchModelAccessArrivals(queryClient), [queryClient]);

  const contextValue = useMemo(
    () => ({ settings, updatePreferences, isHydrated, rawExperimentalPreferences }),
    [settings, updatePreferences, isHydrated, rawExperimentalPreferences]
  );

  return <UserSettingsContext.Provider value={contextValue}>{children}</UserSettingsContext.Provider>;
};

export const useServerSettings = () => {
  const { settings } = useContext(UserSettingsContext);
  return { serverSettings: settings.serverSettings };
};

export const useUserSettings = () => {
  const context = useContext(UserSettingsContext);
  if (!context) throw new Error('useUserSettings must be used within a UserSettingsProvider');
  return context;
};
