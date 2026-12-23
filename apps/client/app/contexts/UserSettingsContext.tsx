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
   * Saves go one at a time; a call made while one is in flight joins the next save (a telemetry
   * re-run always gets its own). Resolves with what the server reported for the save that carried
   * this call, or undefined when that save did not land.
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
 * On success it also reports `savedAt`, the saved copy's server write time, when the response has one.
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
): Promise<
  | { result: PreferencesSaveResult; savedAt: number | undefined; savedPreferences: IUserPreferences | undefined }
  | undefined
> {
  try {
    const saved = (await updateUserToServer(userId, {
      preferences,
      ...(rerunTelemetryDeletion && { rerunTelemetryDeletion: true }),
    })) as (PreferencesSaveResult & { updatedAt?: unknown; preferences?: IUserPreferences | null }) | null | undefined;
    return {
      result: { telemetryDeletion: saved?.telemetryDeletion },
      savedAt: serverWriteTime(saved),
      // The row as re-read after the write: the copy `savedAt` belongs to.
      savedPreferences: saved?.preferences ?? undefined,
    };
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

/** Pending values, optionally only those picked no later than `maxSeq`. */
function pendingValues(pending: PendingWrites, maxSeq = Infinity): Partial<IUserPreferences> {
  return Object.fromEntries(
    [...pending].filter(([, entry]) => entry.seq <= maxSeq).map(([key, entry]) => [key, entry.value])
  );
}

/** Per experimental toggle: the latest pick no save has settled yet, and its sequence number. */
type PendingToggles = Map<ExperimentalFeature, { value: boolean; seq: number }>;

function pendingToggleValues(pending: PendingToggles): Partial<Record<ExperimentalFeature, boolean>> {
  return Object.fromEntries([...pending].map(([feature, entry]) => [feature, entry.value]));
}

/** Drops each of `keys` whose pending pick is no later than `seq`; returns the keys dropped. */
function releaseSettled<K>(pending: Map<K, { seq: number }>, keys: readonly K[], seq: number): K[] {
  return keys.filter(key => {
    const entry = pending.get(key);
    if (!entry || entry.seq > seq) return false;
    pending.delete(key);
    return true;
  });
}

/** Settings with every unsettled pick laid over them, so a server value cannot replace a newer pick. */
function withPendingWrites(settings: UserSettings, pending: PendingWrites, toggles: PendingToggles): UserSettings {
  const next = Object.assign({ ...settings }, pendingValues(pending));
  if (toggles.size > 0) {
    next.experimentalFeatures = { ...settings.experimentalFeatures, ...pendingToggleValues(toggles) };
  }
  return next;
}

/** The server write time of a user copy in ms (its updatedAt), or undefined when it has none. */
function serverWriteTime(user: { updatedAt?: unknown } | null | undefined): number | undefined {
  const value = user?.updatedAt;
  if (!(value instanceof Date) && typeof value !== 'string') return undefined;
  const ms = new Date(value).getTime();
  return Number.isNaN(ms) ? undefined : ms;
}

/** One preferences save waiting for the save ahead of it; later calls merge into it. */
interface QueuedPreferencesWrite {
  userId: string;
  diff: Partial<IUserPreferences>;
  /** Never merged with another call, so the server runs the deletion for exactly this save. */
  rerunTelemetryDeletion: boolean;
  /** Sequence number of the latest call merged in. */
  seq: number;
  /** Each merged caller's resolver: they all get this save's result. */
  waiters: Array<(result: PreferencesSaveResult | undefined) => void>;
}

/** Latest value wins per key; experimental toggles from both are kept. */
function mergeDiffs(older: Partial<IUserPreferences>, newer: Partial<IUserPreferences>): Partial<IUserPreferences> {
  const merged = { ...older, ...newer };
  if (older.experimentalFeatures || newer.experimentalFeatures) {
    merged.experimentalFeatures = { ...older.experimentalFeatures, ...newer.experimentalFeatures };
  }
  return merged;
}

/** The acknowledged values of the keys and toggles `diff` carries, for those a save has acknowledged. */
function acknowledgedPicks(
  acknowledged: Partial<IUserPreferences>,
  diff: Partial<IUserPreferences>
): Partial<IUserPreferences> {
  const keys = (Object.keys(diff) as Array<keyof IUserPreferences>).filter(
    key => key !== 'experimentalFeatures' && key in acknowledged
  );
  const picks: Partial<IUserPreferences> = Object.fromEntries(keys.map(key => [key, acknowledged[key]]));
  const ackToggles = acknowledged.experimentalFeatures ?? {};
  const toggles = Object.keys(diff.experimentalFeatures ?? {}).filter(feature => feature in ackToggles);
  if (toggles.length > 0) {
    picks.experimentalFeatures = Object.fromEntries(toggles.map(feature => [feature, ackToggles[feature]]));
  }
  return picks;
}

/** Rollback baseline: per key and toggle, the value the latest successful save sent, and its write time. */
interface PreferencesBaseline {
  userId: string;
  preferences: Partial<IUserPreferences>;
  savedAt: number | undefined;
}

/** The newest server copy of the preferences this tab has seen, and its write time. */
interface ServerPreferencesCopy {
  userId: string;
  preferences: Partial<IUserPreferences>;
  writtenAt: number;
}

/** `baseline` with the copy's values for the keys it holds, when the copy is the same account's and newer. */
function withNewerServerCopy(baseline: PreferencesBaseline, copy: ServerPreferencesCopy | null): PreferencesBaseline {
  if (!copy || copy.userId !== baseline.userId) return baseline;
  if (baseline.savedAt === undefined || copy.writtenAt <= baseline.savedAt) return baseline;
  return {
    userId: baseline.userId,
    preferences: acknowledgedPicks(copy.preferences, baseline.preferences),
    savedAt: copy.writtenAt,
  };
}

/**
 * The user's preferences, with the baseline's values laid over them when this copy of the same account
 * was written before the baseline: a delayed older push can replace the store's copy after a newer one.
 * A copy in `optimisticCopies` is left as is: it was built over those values and may hold picks in flight.
 */
function withNewestConfirmed(
  user: { id: string; preferences?: IUserPreferences | null; updatedAt?: unknown },
  baseline: PreferencesBaseline | null,
  optimisticCopies: WeakSet<object>
): Partial<IUserPreferences> {
  const preferences = user.preferences ?? {};
  const writtenAt = serverWriteTime(user);
  if (optimisticCopies.has(preferences) || baseline?.userId !== user.id) return preferences;
  if (baseline.savedAt === undefined || writtenAt === undefined) return preferences;
  return writtenAt < baseline.savedAt ? mergeDiffs(preferences, baseline.preferences) : preferences;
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
  // Toggle picks no save has settled yet, laid over the store's toggles like scalar picks are
  // (pendingWritesRef below): an older push must not flip the switch back while its save waits.
  const pendingTogglesRef = useRef<PendingToggles>(new Map());

  useEffect(() => {
    setRawExperimentalPreferences({
      ...(currentUser?.preferences?.experimentalFeatures as Partial<Record<ExperimentalFeature, boolean>>),
      ...pendingToggleValues(pendingTogglesRef.current),
    });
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

  // Scalar picks no save has confirmed yet (in flight or queued), laid over every server value
  // applied below: an echo of an OLDER save can land while a newer pick for the same key waits.
  const pendingWritesRef = useRef<PendingWrites>(new Map());
  const writeSeqRef = useRef(0);
  // Preference saves go one at a time, in call order. Each PUT carries the whole preferences
  // object and the server keeps whichever finishes last, so two in flight at once can persist an
  // older pick. Calls made while a save is in flight wait here, merged into one trailing save.
  const writeQueueRef = useRef<QueuedPreferencesWrite[]>([]);
  const writeInFlightRef = useRef(false);
  // Per key and per toggle, the value the latest successful save sent for it: the rollback
  // baseline for a failed save, since the store copy may be an older echo that lacks it.
  // `savedAt` is the server write time of that baseline, when known.
  const acknowledgedRef = useRef<PreferencesBaseline | null>(null);
  // Kept whether or not a save has been acknowledged yet, so a server copy that lands before the
  // first response still wins over that response when it was written later.
  const latestServerCopyRef = useRef<ServerPreferencesCopy | null>(null);
  // The preferences objects of this provider's optimistic store writes. Such a copy holds unsaved
  // picks under the updatedAt of the copy it was spread from, so it must never count as a server value.
  const localPreferencesRef = useRef(new WeakSet<object>());

  // A server copy written after the baseline holds the newest value of each key, so it becomes the
  // baseline for the keys the baseline holds: a failed save then restores what another tab saved
  // since, not this tab's older value. An older echo (written before it) leaves the baseline alone.
  // The copy is also kept for the responses still to come, which merge it in the same way.
  useEffect(
    () =>
      useUser.subscribe(({ currentUser: user }) => {
        const writtenAt = serverWriteTime(user);
        if (!user || writtenAt === undefined) return;
        if (user.preferences && localPreferencesRef.current.has(user.preferences)) return;
        const latest = latestServerCopyRef.current;
        if (latest?.userId === user.id && writtenAt <= latest.writtenAt) return;
        const copy = { userId: user.id, preferences: user.preferences ?? {}, writtenAt };
        latestServerCopyRef.current = copy;
        if (acknowledgedRef.current) acknowledgedRef.current = withNewerServerCopy(acknowledgedRef.current, copy);
      }),
    []
  );

  // Apply server preferences when content changes (not on every reference change).
  // An absent preferences object is a real state, not just "not loaded yet" - the model
  // defaults it to null - so it must reset the derived values rather than be skipped.
  // Skipping it would strand a failed write's optimistic value on screen for any user who
  // has never saved a preference. serverSettings comes from the admin effect below and is
  // carried over, since mergeServerPreferences only knows about preference-derived fields.
  useEffect(() => {
    setSettings(prev => ({
      ...withPendingWrites(
        mergeServerPreferences(serverPreferences),
        pendingWritesRef.current,
        pendingTogglesRef.current
      ),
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

  // Show what the store holds now, under the picks still pending. For paths the server-apply
  // effect does not re-run on, because the store's preferences did not change content.
  const showStorePreferences = useCallback(() => {
    const preferences = useUser.getState().currentUser?.preferences;
    setSettings(prev => ({
      ...withPendingWrites(mergeServerPreferences(preferences), pendingWritesRef.current, pendingTogglesRef.current),
      serverSettings: prev.serverSettings,
    }));
    setRawExperimentalPreferences({
      ...(preferences?.experimentalFeatures as Partial<Record<ExperimentalFeature, boolean>>),
      ...pendingToggleValues(pendingTogglesRef.current),
    });
  }, []);

  // Sends one save. The payload is built now, not when it was queued, from the store as the
  // save ahead of it left it, so it carries every earlier pick (experimental toggles included).
  const sendWrite = useCallback(
    async ({ userId, diff, rerunTelemetryDeletion, seq }: QueuedPreferencesWrite) => {
      const scalarKeys = SCALAR_PREF_KEYS.filter(key => diff[key] != null);
      const toggleKeys = Object.keys(diff.experimentalFeatures ?? {}) as ExperimentalFeature[];
      // This save's keys that no later call has picked again; a re-picked key stays pending
      // until the save carrying the newer pick settles.
      const releaseOwnKeys = () => releaseSettled(pendingWritesRef.current, scalarKeys, seq);
      const releaseOwnToggles = () => releaseSettled(pendingTogglesRef.current, toggleKeys, seq).length > 0;
      const currentUser = useUser.getState().currentUser;
      // The account changed while this save waited, so it is no longer this user's to send.
      if (currentUser?.id !== userId) {
        const releasedToggles = releaseOwnToggles();
        if (releaseOwnKeys().length > 0 || releasedToggles) showStorePreferences();
        return undefined;
      }
      const basePreferences = withNewestConfirmed(currentUser, acknowledgedRef.current, localPreferencesRef.current);
      const fullPreferences = {
        ...basePreferences,
        // Only picks made up to this save: a later pick belongs to the save queued for it.
        ...pendingValues(pendingWritesRef.current, seq),
        ...diff,
        ...(diff.experimentalFeatures
          ? {
              experimentalFeatures: {
                ...basePreferences.experimentalFeatures,
                ...diff.experimentalFeatures,
              },
            }
          : {}),
      };
      // Write through to the store, not just the server: otherwise the stale value is persisted and
      // reseeded as identify initialData (5-min staleTime skips the refetch), reverting on reload when
      // the `users` socket is silent. See useGetIdentify initialData guard.
      const previousPreferences = currentUser.preferences;
      // Read when this save settles: a newer server copy can move the baseline while it is in flight.
      const readAcknowledged = () => (acknowledgedRef.current?.userId === userId ? acknowledgedRef.current : null);
      localPreferencesRef.current.add(fullPreferences);
      useUser.getState().setCurrentUser({ ...currentUser, preferences: fullPreferences });
      const outcome = await persistPreferences(userId, fullPreferences, {
        logLabel: 'preferences',
        fallbackMessage: 'Could not save your preference change. Please try again.',
        rerunTelemetryDeletion,
        rollback: () => {
          const released = releaseOwnKeys();
          const releasedToggles = releaseOwnToggles();
          const store = useUser.getState();
          // The keys this save carried go back to what the server last acknowledged, not to the
          // copy an older echo left in the store; the queued save of a re-picked key sends its own.
          const picks = acknowledgedPicks(readAcknowledged()?.preferences ?? {}, diff);
          const hasPicks = Object.keys(picks).length > 0;
          // The store holds the very object this save set, so a different reference means a
          // server echo landed after us and must not be undone beyond those keys.
          const ownCopy = store.currentUser?.preferences === fullPreferences;
          if (store.currentUser && (ownCopy || (hasPicks && store.currentUser.id === userId))) {
            const base = ownCopy ? previousPreferences : store.currentUser.preferences;
            // Restore only preferences: other fields may have moved since (a credits push, say),
            // and reinstating the whole snapshot would revert those too.
            store.setCurrentUser({
              ...store.currentUser,
              preferences: hasPicks ? mergeDiffs(base ?? {}, picks) : base,
            });
            // identify is seeded from the store behind a 5-minute staleTime, so ask for a
            // reconcile instead of waiting for a socket push to correct it.
            void queryClient.invalidateQueries({ queryKey: ['identify'] });
          }
          // A key picked again since stays on screen; the queued save carrying it goes next.
          if (released.length > 0 || releasedToggles) showStorePreferences();
        },
      });
      if (!outcome) return undefined;
      const { savedAt, savedPreferences } = outcome;
      // Newest confirmed value per key: a server copy written after this save, even one that landed
      // before any save was acknowledged, wins over the values this save sent. The reply's own copy
      // goes first: another tab's write can land between this write and the re-read that dates it.
      const baseline = withNewerServerCopy(
        { userId, preferences: mergeDiffs(readAcknowledged()?.preferences ?? {}, savedPreferences ?? diff), savedAt },
        latestServerCopyRef.current
      );
      acknowledgedRef.current = baseline;
      const confirmed = releaseOwnKeys();
      const releasedToggles = releaseOwnToggles();
      const store = useUser.getState();
      const storedPreferences = store.currentUser?.preferences;
      const storedToggles = storedPreferences?.experimentalFeatures ?? {};
      // Toggles no queued call flips again: a queued call's own save carries its newer pick.
      const savedToggles = Object.entries(diff.experimentalFeatures ?? {}).filter(
        ([feature]) => !writeQueueRef.current.some(queued => feature in (queued.diff.experimentalFeatures ?? {}))
      );
      const settled: Partial<IUserPreferences> = Object.fromEntries(confirmed.map(key => [key, diff[key]]));
      if (savedToggles.length > 0) settled.experimentalFeatures = Object.fromEntries(savedToggles);
      // The newest confirmed value of each key this save settled, read from the baseline: an older echo
      // may have replaced the store's copy while this save was in flight, even after a newer push.
      const newest = acknowledgedPicks(baseline.preferences, settled);
      const { experimentalFeatures: newestToggles = {}, ...newestValues } = newest;
      // The store seeds identify and the next save's payload, so it must hold those values.
      if (
        store.currentUser?.id === userId &&
        (Object.entries(newestValues).some(([key, value]) => storedPreferences?.[key as ScalarPrefKey] !== value) ||
          Object.entries(newestToggles).some(([feature, value]) => storedToggles[feature] !== value))
      ) {
        store.setCurrentUser({ ...store.currentUser, preferences: mergeDiffs(storedPreferences ?? {}, newest) });
      } else if (confirmed.length > 0 || releasedToggles) {
        showStorePreferences();
      }
      return outcome.result;
    },
    [queryClient, showStorePreferences]
  );

  const drainWrites = useCallback(async () => {
    if (writeInFlightRef.current) return;
    writeInFlightRef.current = true;
    try {
      for (let next = writeQueueRef.current.shift(); next; next = writeQueueRef.current.shift()) {
        let result: PreferencesSaveResult | undefined;
        try {
          result = await sendWrite(next);
        } catch (error) {
          // Unexpected (persistPreferences catches request failures); the saves behind it still go.
          console.warn('[UserSettings] Failed to send preferences', error);
        } finally {
          for (const resolve of next.waiters) resolve(result);
        }
      }
    } finally {
      writeInFlightRef.current = false;
    }
  }, [sendWrite]);

  // Single entry point: update local state optimistically, then queue the save (see writeQueueRef)
  const updatePreferences = useCallback(
    (diff: Partial<IUserPreferences>, options?: UpdatePreferencesOptions) => {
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

      if (!currentUser?.id) return Promise.resolve(undefined);
      const userId = currentUser.id;
      // Each pick stays pending until the save carrying it settles, so an older echo cannot revert it;
      // every save sent meanwhile, of any key, carries a pending scalar pick.
      const seq = ++writeSeqRef.current;
      for (const key of SCALAR_PREF_KEYS) {
        if (diff[key] != null) pendingWritesRef.current.set(key, { value: diff[key], seq });
      }
      for (const [feature, value] of Object.entries(diff.experimentalFeatures ?? {})) {
        if (typeof value === 'boolean') pendingTogglesRef.current.set(feature as ExperimentalFeature, { value, seq });
      }
      const rerunTelemetryDeletion = Boolean(options?.rerunTelemetryDeletion);
      return new Promise<PreferencesSaveResult | undefined>(resolve => {
        const queue = writeQueueRef.current;
        const last = queue[queue.length - 1];
        if (last && last.userId === userId && !last.rerunTelemetryDeletion && !rerunTelemetryDeletion) {
          last.diff = mergeDiffs(last.diff, diff);
          last.seq = seq;
          last.waiters.push(resolve);
        } else {
          queue.push({ userId, diff, rerunTelemetryDeletion, seq, waiters: [resolve] });
        }
        void drainWrites();
      });
    },
    [currentUser, drainWrites]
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
    const fullPreferences = {
      ...withNewestConfirmed(currentUser, acknowledgedRef.current, localPreferencesRef.current),
      language: currentLanguage,
    };
    // Write through to the store as updatePreferences does: identify is reseeded from it on
    // reload, so a stale store language would bring the old value back.
    const previousPreferences = currentUser.preferences;
    localPreferencesRef.current.add(fullPreferences);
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
