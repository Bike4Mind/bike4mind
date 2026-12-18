import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderHook, act, waitFor } from '@testing-library/react';
import React from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { stepTextSize, type TextSize } from '@bike4mind/common';
import { UserSettingsProvider, useUserSettings } from './UserSettingsContext';

type MockUser = { id: string; preferences: Record<string, unknown> } & Record<string, unknown>;

const defaultUser = (): MockUser => ({ id: 'u1', preferences: { experimentalFeatures: {} } });

// Real zustand stores rather than plain stubs: the write-failure rollback is only observable
// if a store write actually re-renders the provider, which is what drives `settings` and
// `rawExperimentalPreferences` back to the pre-write values.
vi.mock('@client/app/contexts/UserContext', async () => {
  const { create } = await vi.importActual<typeof import('zustand')>('zustand');
  const useUser = create<{
    currentUser: MockUser | null;
    isHydrated: boolean;
    setCurrentUser: (user: MockUser) => void;
  }>(set => ({
    currentUser: { id: 'u1', preferences: { experimentalFeatures: {} } },
    isHydrated: true,
    setCurrentUser: user => set({ currentUser: user }),
  }));
  return { useUser };
});

vi.mock('@client/app/contexts/TranslationProvider', async () => {
  const { create } = await vi.importActual<typeof import('zustand')>('zustand');
  const useLanguage = create<{ language: string; setLanguage: (language: string) => void }>(set => ({
    language: 'en',
    setLanguage: language => set({ language }),
  }));
  return { useLanguage };
});

const { mockToastError } = vi.hoisted(() => ({ mockToastError: vi.fn() }));
vi.mock('sonner', () => ({ toast: { error: mockToastError } }));

const { mockServerSettings } = vi.hoisted(() => ({ mockServerSettings: { data: undefined as unknown } }));
vi.mock('@client/app/hooks/data/settings', () => ({
  useSettingsFromServer: () => mockServerSettings,
}));

vi.mock('@client/app/utils/react-query', () => ({
  updateAllQueryData: vi.fn(),
  useSubscribeCollection: vi.fn(),
}));

vi.mock('@client/app/utils/userAPICalls', () => ({
  updateUserToServer: vi.fn().mockResolvedValue({}),
}));

const { mockHandleRevision, mockStopWatching, mockWatchArrivals } = vi.hoisted(() => {
  const mockStopWatching = vi.fn();
  return { mockHandleRevision: vi.fn(), mockStopWatching, mockWatchArrivals: vi.fn(() => mockStopWatching) };
});
vi.mock('@client/app/hooks/data/modelListRevision', () => ({
  handleModelListRevisionSetting: mockHandleRevision,
  watchModelListArrivals: mockWatchArrivals,
}));
const { mockHandleAccessRevision, mockStopWatchingAccess, mockWatchAccessArrivals } = vi.hoisted(() => {
  const mockStopWatchingAccess = vi.fn();
  return {
    mockHandleAccessRevision: vi.fn(),
    mockStopWatchingAccess,
    mockWatchAccessArrivals: vi.fn(() => mockStopWatchingAccess),
  };
});
vi.mock('@client/app/hooks/data/modelAccessRevision', () => ({
  handleModelAccessRevisionSetting: mockHandleAccessRevision,
  watchModelAccessArrivals: mockWatchAccessArrivals,
}));

const { useUser } = await import('@client/app/contexts/UserContext');
const { useLanguage } = await import('@client/app/contexts/TranslationProvider');
const { updateUserToServer } = await import('@client/app/utils/userAPICalls');
const { useSubscribeCollection } = await import('@client/app/utils/react-query');

const storedUser = () => useUser.getState().currentUser as MockUser;
const storedPrefs = () => storedUser().preferences as Record<string, unknown>;
const storedFeatures = () => storedPrefs().experimentalFeatures as Record<string, boolean>;

/**
 * An axios-shaped rejection. Deliberately a plain object rather than a real `AxiosError`:
 * axios resolves both predicates by property, not prototype - `isAxiosError` is
 * `isObject(payload) && payload.isAxiosError === true`, and `isCancel` is `!!value.__CANCEL__`.
 * If a future axios tightened either to a prototype check, these helpers would need real
 * instances instead.
 */
function axiosError(status: number, data?: unknown) {
  return Object.assign(new Error(`Request failed with status code ${status}`), {
    isAxiosError: true,
    response: { status, data },
  });
}

function cancelError() {
  return Object.assign(new Error('canceled'), { __CANCEL__: true });
}

function makeWrapper(client = new QueryClient({ defaultOptions: { queries: { retry: false } } })) {
  function Wrapper({ children }: { children: React.ReactNode }) {
    return (
      <QueryClientProvider client={client}>
        <UserSettingsProvider>{children}</UserSettingsProvider>
      </QueryClientProvider>
    );
  }
  return Wrapper;
}

function resetStores() {
  useUser.setState({ currentUser: defaultUser(), isHydrated: true });
  useLanguage.setState({ language: 'en' });
  mockServerSettings.data = undefined;
  vi.mocked(updateUserToServer).mockReset().mockResolvedValue({});
}

describe('UserSettingsContext - rawExperimentalPreferences optimistic update', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetStores();
  });

  it('reflects the toggled value in rawExperimentalPreferences immediately, without waiting for a server echo', () => {
    const { result } = renderHook(() => useUserSettings(), { wrapper: makeWrapper() });

    expect(result.current.rawExperimentalPreferences.enableAgents).toBeUndefined();

    act(() => {
      result.current.updatePreferences({ experimentalFeatures: { enableAgents: true } });
    });

    expect(result.current.rawExperimentalPreferences.enableAgents).toBe(true);
  });

  it('toggles false immediately in rawExperimentalPreferences when set to false', () => {
    const { result } = renderHook(() => useUserSettings(), { wrapper: makeWrapper() });

    act(() => {
      result.current.updatePreferences({ experimentalFeatures: { enableAgents: true } });
    });
    expect(result.current.rawExperimentalPreferences.enableAgents).toBe(true);

    act(() => {
      result.current.updatePreferences({ experimentalFeatures: { enableAgents: false } });
    });
    expect(result.current.rawExperimentalPreferences.enableAgents).toBe(false);
  });

  it('only updates the toggled key without clobbering other keys in rawExperimentalPreferences', () => {
    const { result } = renderHook(() => useUserSettings(), { wrapper: makeWrapper() });

    act(() => {
      result.current.updatePreferences({ experimentalFeatures: { enableArtifacts: true } });
    });
    act(() => {
      result.current.updatePreferences({ experimentalFeatures: { enableAgents: true } });
    });

    expect(result.current.rawExperimentalPreferences.enableArtifacts).toBe(true);
    expect(result.current.rawExperimentalPreferences.enableAgents).toBe(true);
  });

  // guards the store write-through in updatePreferences (delete that line -> this fails).
  it('writes the toggled preference through to the useUser store', () => {
    const { result } = renderHook(() => useUserSettings(), { wrapper: makeWrapper() });

    act(() => {
      result.current.updatePreferences({ experimentalFeatures: { enableAgents: true } });
    });

    expect(storedFeatures().enableAgents).toBe(true);
  });
});

describe('UserSettingsContext - scalar preference round-trip', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetStores();
  });

  it('defaults showSplashCards to false when the server has no value', () => {
    const { result } = renderHook(() => useUserSettings(), { wrapper: makeWrapper() });
    expect(result.current.settings.showSplashCards).toBe(false);
  });

  // A scalar pref only survives a reload if it is in SCALAR_PREF_KEYS *and* both
  // server-side allowlists (the Zod updateUserSchema and the Mongoose
  // UserPreferencesSchema). This covers the client half: drop the key from
  // SCALAR_PREF_KEYS and the optimistic read below reverts to the default.
  it('applies showSplashCards optimistically and persists it to the server', () => {
    const { result } = renderHook(() => useUserSettings(), { wrapper: makeWrapper() });

    act(() => {
      result.current.updatePreferences({ showSplashCards: true });
    });

    expect(result.current.settings.showSplashCards).toBe(true);
    expect(updateUserToServer).toHaveBeenCalledWith(
      'u1',
      expect.objectContaining({ preferences: expect.objectContaining({ showSplashCards: true }) })
    );
    expect(storedPrefs().showSplashCards).toBe(true);
  });

  // The preferences effect rebuilds settings wholesale from mergeServerPreferences, which
  // knows nothing about admin settings - so it has to carry them over or a preference change
  // blanks every server-settings consumer until the admin effect happens to run again.
  it('keeps admin serverSettings when a preference changes', () => {
    mockServerSettings.data = [{ settingName: 'foo', settingValue: 'bar' }];
    const { result } = renderHook(() => useUserSettings(), { wrapper: makeWrapper() });
    expect(result.current.settings.serverSettings).toHaveLength(1);

    act(() => {
      result.current.updatePreferences({ showSplashCards: true });
    });

    expect(result.current.settings.serverSettings).toHaveLength(1);
  });

  it('merges a server-provided showSplashCards over the default', () => {
    useUser.setState({ currentUser: { id: 'u1', preferences: { experimentalFeatures: {}, showSplashCards: true } } });
    const { result } = renderHook(() => useUserSettings(), { wrapper: makeWrapper() });
    expect(result.current.settings.showSplashCards).toBe(true);
  });
});

// Pins the failure/race boundary the user-feedback work rests on: a lost concurrent
// toggle and a failed write are DIFFERENT events, and only the latter reaches the
// rejection path. Without this, a future reader could reasonably assume adding user
// feedback to the write path would also fire on the benign race.
describe('UserSettingsContext - concurrent toggles vs. a failed write', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetStores();
  });

  it('does not reach the write-failure path when a concurrent toggle loses the race', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    // The server accepts BOTH racing writes - the loser is overwritten, not rejected.
    vi.mocked(updateUserToServer).mockResolvedValue({});

    const { result } = renderHook(() => useUserSettings(), { wrapper: makeWrapper() });

    // Same tick, so neither call sees the other's store write: this is the race.
    await act(async () => {
      result.current.updatePreferences({ experimentalFeatures: { enableAgents: true } });
      result.current.updatePreferences({ experimentalFeatures: { enableArtifacts: true } });
    });

    expect(updateUserToServer).toHaveBeenCalledTimes(2);
    expect(warn).not.toHaveBeenCalled();
    expect(mockToastError).not.toHaveBeenCalled();

    warn.mockRestore();
  });

  it('silently drops the losing toggle from the persisted payload', async () => {
    vi.mocked(updateUserToServer).mockResolvedValue({});

    const { result } = renderHook(() => useUserSettings(), { wrapper: makeWrapper() });

    await act(async () => {
      result.current.updatePreferences({ experimentalFeatures: { enableAgents: true } });
      result.current.updatePreferences({ experimentalFeatures: { enableArtifacts: true } });
    });

    // Both calls built their payload from the same stale base, so the second write
    // carries only its own key - enableAgents never reaches the server.
    const secondPayload = vi.mocked(updateUserToServer).mock.calls[1][1] as {
      preferences: { experimentalFeatures: Record<string, boolean> };
    };
    expect(secondPayload.preferences.experimentalFeatures.enableArtifacts).toBe(true);
    expect(secondPayload.preferences.experimentalFeatures.enableAgents).toBeUndefined();
  });

  it('reaches the write-failure path when the server genuinely rejects', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.mocked(updateUserToServer).mockRejectedValue(axiosError(422));

    const { result } = renderHook(() => useUserSettings(), { wrapper: makeWrapper() });

    await act(async () => {
      result.current.updatePreferences({ experimentalFeatures: { enableAgents: true } });
    });

    expect(warn).toHaveBeenCalled();

    warn.mockRestore();
  });
});

describe('UserSettingsContext - telemetry deletion outcome', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetStores();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  it('sends the re-run flag with the save and resolves with the reported outcome', async () => {
    vi.mocked(updateUserToServer).mockResolvedValue({
      id: 'u1',
      telemetryDeletion: { verified: false, remainingCount: 2 },
    });
    const { result } = renderHook(() => useUserSettings(), { wrapper: makeWrapper() });

    let saved: Awaited<ReturnType<typeof result.current.updatePreferences>>;
    await act(async () => {
      saved = await result.current.updatePreferences(
        { contextTelemetryLevel: 'none' },
        { rerunTelemetryDeletion: true }
      );
    });

    expect(updateUserToServer).toHaveBeenCalledWith('u1', {
      preferences: expect.objectContaining({ contextTelemetryLevel: 'none' }),
      rerunTelemetryDeletion: true,
    });
    expect(saved!).toEqual({ telemetryDeletion: { verified: false, remainingCount: 2 } });
  });

  it('leaves the flag out of an ordinary save and reports no deletion', async () => {
    const { result } = renderHook(() => useUserSettings(), { wrapper: makeWrapper() });

    let saved: Awaited<ReturnType<typeof result.current.updatePreferences>>;
    await act(async () => {
      saved = await result.current.updatePreferences({ showSplashCards: true });
    });

    expect(vi.mocked(updateUserToServer).mock.calls[0][1]).not.toHaveProperty('rerunTelemetryDeletion');
    expect(saved!).toEqual({ telemetryDeletion: undefined });
  });

  it('resolves undefined when the write does not land', async () => {
    vi.mocked(updateUserToServer).mockRejectedValue(axiosError(500));
    const { result } = renderHook(() => useUserSettings(), { wrapper: makeWrapper() });

    let saved: Awaited<ReturnType<typeof result.current.updatePreferences>> = {};
    await act(async () => {
      saved = await result.current.updatePreferences(
        { contextTelemetryLevel: 'none' },
        { rerunTelemetryDeletion: true }
      );
    });

    expect(saved).toBeUndefined();
  });
});

describe('UserSettingsContext - preferences write failure feedback', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetStores();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  it('toasts once when the write fails', async () => {
    vi.mocked(updateUserToServer).mockRejectedValue(axiosError(500));
    const { result } = renderHook(() => useUserSettings(), { wrapper: makeWrapper() });

    await act(async () => {
      result.current.updatePreferences({ showSplashCards: true });
    });

    expect(mockToastError).toHaveBeenCalledTimes(1);
    expect(mockToastError.mock.calls[0][0]).toMatch(/could not save/i);
  });

  // The 422 that made #1126's telemetry control look dead: the server says which value it
  // rejected, so that message is worth more to the user than a generic line.
  it('surfaces the server error message when the response carries one', async () => {
    vi.mocked(updateUserToServer).mockRejectedValue(
      axiosError(422, { error: 'Invalid contextTelemetryLevel: expected none | basic | enhanced' })
    );
    const { result } = renderHook(() => useUserSettings(), { wrapper: makeWrapper() });

    await act(async () => {
      result.current.updatePreferences({ contextTelemetryLevel: 'enhanced' });
    });

    expect(mockToastError).toHaveBeenCalledWith(
      'Invalid contextTelemetryLevel: expected none | basic | enhanced',
      expect.anything()
    );
  });

  // The 5xx catch-all in server/middlewares/errorHandler.ts sets `error` from the thrown
  // exception, so on an unmapped 500 that field names hosts, collections or indexes. Without the
  // status gate this would be toasted verbatim - internal-detail disclosure, and unactionable.
  it('does not surface the server error string on a 5xx', async () => {
    vi.mocked(updateUserToServer).mockRejectedValue(
      axiosError(500, { error: 'E11000 duplicate key error collection: b4m-stage.users index: email_1' })
    );
    const { result } = renderHook(() => useUserSettings(), { wrapper: makeWrapper() });

    await act(async () => {
      result.current.updatePreferences({ showSplashCards: true });
    });

    expect(mockToastError.mock.calls[0][0]).toMatch(/could not save/i);
    expect(mockToastError.mock.calls[0][0]).not.toMatch(/E11000|b4m-stage/);
  });

  it('does not surface a bare Forbidden from a 403', async () => {
    vi.mocked(updateUserToServer).mockRejectedValue(axiosError(403, { error: 'Forbidden' }));
    const { result } = renderHook(() => useUserSettings(), { wrapper: makeWrapper() });

    await act(async () => {
      result.current.updatePreferences({ showSplashCards: true });
    });

    expect(mockToastError.mock.calls[0][0]).toMatch(/could not save/i);
  });

  it('falls back to a generic message when the server error is not a usable string', async () => {
    vi.mocked(updateUserToServer).mockRejectedValue(axiosError(500, { error: { code: 'E_INTERNAL' } }));
    const { result } = renderHook(() => useUserSettings(), { wrapper: makeWrapper() });

    await act(async () => {
      result.current.updatePreferences({ showSplashCards: true });
    });

    expect(mockToastError.mock.calls[0][0]).toMatch(/could not save/i);
  });

  // The api interceptor already refreshes then redirects on 401; a toast would stack noise
  // on top of a session teardown the user cannot act on.
  it('stays quiet on a mid-MFA 401', async () => {
    vi.mocked(updateUserToServer).mockRejectedValue(axiosError(401, { mfaPending: true }));
    const { result } = renderHook(() => useUserSettings(), { wrapper: makeWrapper() });

    await act(async () => {
      result.current.updatePreferences({ showSplashCards: true });
    });

    expect(mockToastError).not.toHaveBeenCalled();
  });

  // The interceptor's two non-redirecting 401 exits leave the user on a working page with the
  // change lost. `_retryCount` cannot distinguish them - it is only incremented AFTER a
  // successful refresh (ApiContext.tsx:206 and :265), so a transient refresh-endpoint failure
  // (the deploy-window case) arrives with a count of 0 and must still toast.
  it('toasts a 401 the interceptor could not recover from, including a transient refresh failure', async () => {
    vi.mocked(updateUserToServer).mockRejectedValue(axiosError(401));
    const { result } = renderHook(() => useUserSettings(), { wrapper: makeWrapper() });

    await act(async () => {
      result.current.updatePreferences({ showSplashCards: true });
    });

    expect(mockToastError).toHaveBeenCalledTimes(1);
  });

  it('stays quiet on a cancelled request', async () => {
    vi.mocked(updateUserToServer).mockRejectedValue(cancelError());
    const { result } = renderHook(() => useUserSettings(), { wrapper: makeWrapper() });

    await act(async () => {
      result.current.updatePreferences({ showSplashCards: true });
    });

    expect(mockToastError).not.toHaveBeenCalled();
  });

  it('reuses one toast id so a burst of failures cannot stack toasts', async () => {
    vi.mocked(updateUserToServer).mockRejectedValue(axiosError(500));
    const { result } = renderHook(() => useUserSettings(), { wrapper: makeWrapper() });

    await act(async () => {
      result.current.updatePreferences({ experimentalFeatures: { enableAgents: true } });
    });
    await act(async () => {
      result.current.updatePreferences({ experimentalFeatures: { enableArtifacts: true } });
    });

    expect(mockToastError).toHaveBeenCalledTimes(2);
    const ids = mockToastError.mock.calls.map(call => (call[1] as { id?: string }).id);
    expect(ids[0]).toBeDefined();
    expect(ids[1]).toBe(ids[0]);
  });
});

describe('UserSettingsContext - preferences write failure rollback', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetStores();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  // The actual #1256 symptom: without this the optimistic value stays on screen and only
  // reverts on the next reload, so the control looks like it worked.
  it('reverts the optimistic value in the store and in settings when the write fails', async () => {
    vi.mocked(updateUserToServer).mockRejectedValue(axiosError(500));
    const { result } = renderHook(() => useUserSettings(), { wrapper: makeWrapper() });

    await act(async () => {
      result.current.updatePreferences({ showSplashCards: true });
    });

    expect(storedPrefs().showSplashCards).toBeUndefined();
    expect(result.current.settings.showSplashCards).toBe(false);
  });

  it('reverts an experimental feature toggle in rawExperimentalPreferences when the write fails', async () => {
    vi.mocked(updateUserToServer).mockRejectedValue(axiosError(500));
    const { result } = renderHook(() => useUserSettings(), { wrapper: makeWrapper() });

    await act(async () => {
      result.current.updatePreferences({ experimentalFeatures: { enableAgents: true } });
    });

    expect(storedFeatures().enableAgents).toBeUndefined();
    expect(result.current.rawExperimentalPreferences.enableAgents).toBeUndefined();
  });

  // `UserModel` defaults `preferences` to null, so this is the state of every user who has
  // never saved one - and the likeliest population to have a first write rejected. The
  // rollback restores the store to null either way; what this pins is that the derived
  // `settings` follow it instead of stranding the optimistic value on screen.
  it('reverts the on-screen value for a user whose preferences are null', async () => {
    useUser.setState({ currentUser: { id: 'u1', preferences: null } as unknown as MockUser });
    vi.mocked(updateUserToServer).mockRejectedValue(axiosError(500));
    const { result } = renderHook(() => useUserSettings(), { wrapper: makeWrapper() });

    await act(async () => {
      result.current.updatePreferences({ showSplashCards: true });
    });

    expect(result.current.settings.showSplashCards).toBe(false);
  });

  it('preserves unrelated user fields written while the failing request was in flight', async () => {
    let rejectWrite: ((error: unknown) => void) | undefined;
    vi.mocked(updateUserToServer).mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          rejectWrite = reject;
        })
    );
    const { result } = renderHook(() => useUserSettings(), { wrapper: makeWrapper() });

    act(() => {
      result.current.updatePreferences({ showSplashCards: true });
    });
    // A websocket push lands mid-flight, keeping our preferences object but moving another field.
    act(() => {
      useUser.setState({ currentUser: { ...storedUser(), currentCredits: 42 } });
    });

    await act(async () => {
      rejectWrite?.(axiosError(500));
    });

    expect(storedPrefs().showSplashCards).toBeUndefined();
    expect(storedUser().currentCredits).toBe(42);
  });

  // The guard the issue's caution is really about: rollback is the only part of this that can
  // interact with concurrency, and a stale snapshot must never undo a newer write.
  it('does not roll back over a newer write that landed first', async () => {
    let rejectFirst: ((error: unknown) => void) | undefined;
    vi.mocked(updateUserToServer)
      .mockImplementationOnce(
        () =>
          new Promise((_resolve, reject) => {
            rejectFirst = reject;
          })
      )
      .mockResolvedValueOnce({});

    const { result } = renderHook(() => useUserSettings(), { wrapper: makeWrapper() });

    act(() => {
      result.current.updatePreferences({ experimentalFeatures: { enableAgents: true } });
    });
    await act(async () => {
      result.current.updatePreferences({ experimentalFeatures: { enableArtifacts: true } });
    });

    await act(async () => {
      rejectFirst?.(axiosError(500));
    });

    // The second write succeeded and owns the store now; the first write's rollback must
    // leave it alone rather than reinstating its own pre-write snapshot.
    expect(storedFeatures().enableArtifacts).toBe(true);
    expect(result.current.rawExperimentalPreferences.enableArtifacts).toBe(true);
  });
});

describe('UserSettingsContext - language write failure', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetStores();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  it('toasts and restores the previous language when the write fails', async () => {
    vi.mocked(updateUserToServer).mockRejectedValue(axiosError(500));
    renderHook(() => useUserSettings(), { wrapper: makeWrapper() });

    await act(async () => {
      useLanguage.getState().setLanguage('fr');
    });

    expect(mockToastError).toHaveBeenCalledTimes(1);
    expect(mockToastError.mock.calls[0][0]).toMatch(/language/i);
    expect(useLanguage.getState().language).toBe('en');
  });

  // Restoring the language must not look like a fresh user edit, or the rollback writes
  // itself back to the server (and can fail, and toast, forever).
  it('does not write the restored language back to the server', async () => {
    vi.mocked(updateUserToServer).mockRejectedValue(axiosError(500));
    renderHook(() => useUserSettings(), { wrapper: makeWrapper() });

    await act(async () => {
      useLanguage.getState().setLanguage('fr');
    });

    expect(updateUserToServer).toHaveBeenCalledTimes(1);
  });

  it('leaves a newer language choice alone when an older write fails', async () => {
    let rejectFirst: ((error: unknown) => void) | undefined;
    vi.mocked(updateUserToServer)
      .mockImplementationOnce(
        () =>
          new Promise((_resolve, reject) => {
            rejectFirst = reject;
          })
      )
      .mockResolvedValueOnce({});

    renderHook(() => useUserSettings(), { wrapper: makeWrapper() });

    await act(async () => {
      useLanguage.getState().setLanguage('fr');
    });
    await act(async () => {
      useLanguage.getState().setLanguage('de');
    });

    await act(async () => {
      rejectFirst?.(axiosError(500));
    });

    expect(useLanguage.getState().language).toBe('de');
  });
});

describe('UserSettingsContext - switching away from a saved server language', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetStores();
    useUser.setState({ currentUser: { id: 'u1', preferences: { experimentalFeatures: {}, language: 'ja' } } });
    useLanguage.setState({ language: 'ja' });
  });

  it('keeps the newly picked language instead of snapping back to the server value', async () => {
    renderHook(() => useUserSettings(), { wrapper: makeWrapper() });

    await act(async () => {
      useLanguage.getState().setLanguage('en');
    });

    expect(useLanguage.getState().language).toBe('en');
    expect(updateUserToServer).toHaveBeenCalledTimes(1);
    expect(vi.mocked(updateUserToServer).mock.calls[0][1]).toMatchObject({ preferences: { language: 'en' } });
  });

  // identify is reseeded from the store on reload, so a stale store value reverts the pick.
  it('writes the new language through to the useUser store', async () => {
    renderHook(() => useUserSettings(), { wrapper: makeWrapper() });

    await act(async () => {
      useLanguage.getState().setLanguage('en');
    });

    expect(storedPrefs().language).toBe('en');
  });

  it('restores the store language too when the write fails', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.mocked(updateUserToServer).mockRejectedValue(axiosError(500));
    renderHook(() => useUserSettings(), { wrapper: makeWrapper() });

    await act(async () => {
      useLanguage.getState().setLanguage('en');
    });

    expect(useLanguage.getState().language).toBe('ja');
    expect(storedPrefs().language).toBe('ja');
    expect(updateUserToServer).toHaveBeenCalledTimes(1);
  });

  it('still applies a language pushed from the server later', async () => {
    renderHook(() => useUserSettings(), { wrapper: makeWrapper() });

    await act(async () => {
      useUser.setState({ currentUser: { id: 'u1', preferences: { experimentalFeatures: {}, language: 'fr' } } });
    });

    expect(useLanguage.getState().language).toBe('fr');
    expect(updateUserToServer).not.toHaveBeenCalled();
  });
});

describe('UserSettingsContext - isHydrated', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetStores();
  });

  it('exposes the explicit hydration flag from the UserContext store', () => {
    useUser.setState({ isHydrated: true });
    const { result } = renderHook(() => useUserSettings(), { wrapper: makeWrapper() });
    expect(result.current.isHydrated).toBe(true);
  });

  it('is false while the store flag has not flipped, even if currentUser has a preferences key', () => {
    // The refactor stops sniffing `'preferences' in currentUser`; an unhydrated
    // store must read as not-hydrated regardless of the persisted shim's shape.
    useUser.setState({ isHydrated: false });
    const { result } = renderHook(() => useUserSettings(), { wrapper: makeWrapper() });
    expect(result.current.isHydrated).toBe(false);
  });
});

describe('UserSettingsContext - model-list revision wiring', () => {
  beforeEach(() => {
    resetStores();
    vi.clearAllMocks();
  });

  const adminSettingsCallback = () => {
    const call = vi.mocked(useSubscribeCollection).mock.calls.find(([collection]) => collection === 'adminsettings');
    return call?.[2] as unknown as (type: string, data: Record<string, unknown>) => void;
  };

  it('hands every pushed adminsettings write to the model-list revision handler', () => {
    const client = new QueryClient();
    renderHook(() => useUserSettings(), { wrapper: makeWrapper(client) });

    act(() => adminSettingsCallback()('update', { settingName: 'modelListRevision', settingValue: 'rev-2' }));

    expect(mockHandleRevision).toHaveBeenCalledWith(
      client,
      expect.objectContaining({ settingName: 'modelListRevision', settingValue: 'rev-2' })
    );
  });

  it('does not treat a deleted setting row as a new revision', () => {
    renderHook(() => useUserSettings(), { wrapper: makeWrapper() });

    act(() => adminSettingsCallback()('delete', { settingName: 'modelListRevision', settingValue: 'rev-2' }));

    expect(mockHandleRevision).not.toHaveBeenCalled();
    expect(mockHandleAccessRevision).not.toHaveBeenCalled();
  });

  it('hands every pushed adminsettings write to the model access revision handler', () => {
    const client = new QueryClient();
    renderHook(() => useUserSettings(), { wrapper: makeWrapper(client) });

    act(() => adminSettingsCallback()('update', { settingName: 'modelAccessRevision', settingValue: 'acc-2' }));

    expect(mockHandleAccessRevision).toHaveBeenCalledWith(
      client,
      expect.objectContaining({ settingName: 'modelAccessRevision', settingValue: 'acc-2' })
    );
  });

  it('watches the access entries landing for as long as the provider is mounted', () => {
    const client = new QueryClient();
    const { unmount } = renderHook(() => useUserSettings(), { wrapper: makeWrapper(client) });
    expect(mockWatchAccessArrivals).toHaveBeenCalledWith(client);

    unmount();
    expect(mockStopWatchingAccess).toHaveBeenCalledTimes(1);
  });

  it('watches the model list landing for as long as the provider is mounted', () => {
    const client = new QueryClient();
    const { unmount } = renderHook(() => useUserSettings(), { wrapper: makeWrapper(client) });
    expect(mockWatchArrivals).toHaveBeenCalledWith(client);

    unmount();
    expect(mockStopWatching).toHaveBeenCalledTimes(1);
  });
});

describe('UserSettingsContext - model access revision wiring', () => {
  it('refreshes the actual picker query for a non-admin subscription write', async () => {
    resetStores();
    vi.mocked(useSubscribeCollection).mockClear();
    const actual = await vi.importActual<typeof import('@client/app/hooks/data/modelAccessRevision')>(
      '@client/app/hooks/data/modelAccessRevision'
    );
    mockHandleAccessRevision.mockImplementationOnce((queryClient: QueryClient, setting: Record<string, unknown>) =>
      actual.handleModelAccessRevisionSetting(queryClient, setting, () => 0)
    );
    const client = new QueryClient();
    const invalidate = vi.spyOn(client, 'invalidateQueries').mockResolvedValue(undefined);
    client.setQueryData(['llm-model-configurations'], { configurations: [], revision: 'access-1' });
    const { unmount } = renderHook(() => useUserSettings(), { wrapper: makeWrapper(client) });
    const call = vi.mocked(useSubscribeCollection).mock.calls.find(([collection]) => collection === 'adminsettings');
    const callback = call?.[2] as unknown as (type: string, data: Record<string, unknown>) => void;
    act(() => callback('update', { settingName: 'modelAccessRevision', settingValue: 'access-2' }));
    await waitFor(() =>
      expect(invalidate).toHaveBeenCalledWith(
        { queryKey: ['llm-model-configurations'], refetchType: 'all' },
        { throwOnError: true }
      )
    );
    unmount();
  });
});

describe('UserSettingsContext - quick writes of one key: last write wins', () => {
  type Settings = ReturnType<typeof useUserSettings>;
  type HeldWrite = { textSize: unknown; resolve: () => void; reject: (error: unknown) => void };

  let writes: HeldWrite[];
  let seen: TextSize[];

  beforeEach(() => {
    vi.clearAllMocks();
    resetStores();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    useUser.setState({ currentUser: { id: 'u1', preferences: { experimentalFeatures: {}, textSize: 150 } } });
    writes = [];
    seen = [];
    // Every save stays in flight until the test settles it, like PUTs still on the wire.
    vi.mocked(updateUserToServer).mockImplementation(
      (_userId, body) =>
        new Promise((resolve, reject) => {
          writes.push({ textSize: body.preferences?.textSize, resolve: () => resolve({}), reject });
        })
    );
  });

  function renderSettings() {
    return renderHook(
      () => {
        const value = useUserSettings();
        seen.push(value.settings.textSize);
        return value;
      },
      { wrapper: makeWrapper() }
    ).result;
  }

  // What TextSizeStepper does on a click: step from the size on screen and save it.
  function click(result: { current: Settings }, direction: 'smaller' | 'larger') {
    act(() => {
      const target = stepTextSize(result.current.settings.textSize, direction);
      if (target !== null) void result.current.updatePreferences({ textSize: target });
    });
  }

  // A `users` socket push: the server's preferences as of the write it reports.
  function serverEcho(preferences: Record<string, unknown>) {
    act(() => {
      useUser.setState({ currentUser: { ...storedUser(), preferences: { experimentalFeatures: {}, ...preferences } } });
    });
  }

  async function settle(index: number, error?: unknown) {
    await act(async () => {
      if (error) writes[index].reject(error);
      else writes[index].resolve();
    });
  }

  it('lands four quick Smaller clicks from 150 on 90 when the echo of 125 arrives mid-burst', async () => {
    const result = renderSettings();

    click(result, 'smaller');
    click(result, 'smaller');
    click(result, 'smaller');
    expect(writes.map(write => write.textSize)).toEqual([125, 110, 100]);
    const afterThirdClick = seen.length;

    await settle(0);
    serverEcho({ textSize: 125 });
    expect(result.current.settings.textSize).toBe(100);

    click(result, 'smaller');
    serverEcho({ textSize: 110 });
    await settle(1);
    serverEcho({ textSize: 100 });
    await settle(2);
    await settle(3);
    serverEcho({ textSize: 90 });

    expect(writes.map(write => write.textSize)).toEqual([125, 110, 100, 90]);
    expect(seen.slice(afterThirdClick)).not.toContain(125);
    expect(result.current.settings.textSize).toBe(90);
    expect(storedPrefs().textSize).toBe(90);
  });

  it('lands four quick Larger clicks from 90 on 150 when the echo of 100 arrives mid-burst', async () => {
    useUser.setState({ currentUser: { id: 'u1', preferences: { experimentalFeatures: {}, textSize: 90 } } });
    const result = renderSettings();

    click(result, 'larger');
    click(result, 'larger');
    click(result, 'larger');
    const afterThirdClick = seen.length;
    await settle(0);
    serverEcho({ textSize: 100 });
    expect(result.current.settings.textSize).toBe(125);

    click(result, 'larger');
    for (const index of [1, 2, 3]) await settle(index);
    serverEcho({ textSize: 150 });

    expect(writes.map(write => write.textSize)).toEqual([100, 110, 125, 150]);
    expect(seen.slice(afterThirdClick)).not.toContain(100);
    expect(result.current.settings.textSize).toBe(150);
  });

  // The final echo can be slow or missing (a silent socket). The store seeds identify and the
  // next write, so the saved size must be in it, not the older echo's.
  it('puts the saved size back in the store when the last echo seen is an older one', async () => {
    const result = renderSettings();

    click(result, 'smaller');
    click(result, 'smaller');
    await settle(0);
    serverEcho({ textSize: 125 });
    await settle(1);

    expect(storedPrefs().textSize).toBe(110);
    expect(result.current.settings.textSize).toBe(110);
    act(() => {
      void result.current.updatePreferences({ showDebug: true });
    });
    expect(writes[2].textSize).toBe(110);
  });

  it('carries the pending size in a write of another key made while an older echo holds the store', () => {
    const result = renderSettings();

    click(result, 'smaller');
    click(result, 'smaller');
    serverEcho({ textSize: 125 });
    act(() => {
      void result.current.updatePreferences({ showDebug: true });
    });

    expect(writes[2].textSize).toBe(110);
  });

  it('returns to the server value when the latest write fails', async () => {
    const result = renderSettings();

    click(result, 'smaller');
    click(result, 'smaller');
    click(result, 'smaller');
    await settle(0);
    serverEcho({ textSize: 125 });
    await settle(1);
    serverEcho({ textSize: 110 });
    expect(result.current.settings.textSize).toBe(100);

    await settle(2, axiosError(500));

    expect(result.current.settings.textSize).toBe(110);
    expect(mockToastError).toHaveBeenCalledTimes(1);
  });

  it('keeps the later pick when an earlier write fails while it is still pending', async () => {
    const result = renderSettings();

    click(result, 'smaller');
    click(result, 'smaller');
    click(result, 'smaller');
    await settle(0);
    serverEcho({ textSize: 125 });
    await settle(1, axiosError(500));

    expect(result.current.settings.textSize).toBe(100);

    await settle(2);
    serverEcho({ textSize: 100 });
    expect(result.current.settings.textSize).toBe(100);
    expect(storedPrefs().textSize).toBe(100);
  });

  it('still applies a server push for a key with no pending write', async () => {
    const result = renderSettings();

    click(result, 'smaller');
    // Another tab turns debug on; its push still carries the size from before this tab's click.
    serverEcho({ textSize: 150, showDebug: true });

    expect(result.current.settings.showDebug).toBe(true);
    expect(result.current.settings.textSize).toBe(125);

    await settle(0);
    serverEcho({ textSize: 110, showDebug: true });
    expect(result.current.settings.textSize).toBe(110);
  });

  // Why a pending key is released on settle of its latest write and not on an echo that matches
  // it: a size picked twice in one burst matches the FIRST write's echo, and the echo after it
  // is older than the pick on screen.
  it('holds a size picked twice in one burst until its latest write settles', async () => {
    const result = renderSettings();

    click(result, 'smaller');
    click(result, 'larger');
    click(result, 'smaller');
    expect(writes.map(write => write.textSize)).toEqual([125, 150, 125]);

    await settle(0);
    serverEcho({ textSize: 125 });
    await settle(1);
    serverEcho({ textSize: 150 });

    expect(result.current.settings.textSize).toBe(125);
  });
});
