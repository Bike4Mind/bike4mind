import { describe, it, expect, vi, beforeEach, onTestFinished } from 'vitest';
import { render, renderHook, fireEvent, act, waitFor } from '@testing-library/react';
import React from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { DEFAULT_TEXT_SIZE, stepTextSize, type TextSize } from '@bike4mind/common';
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
const { updateAllQueryData, useSubscribeCollection } = await import('@client/app/utils/react-query');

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

    // Same tick: the second write queues behind the first.
    await act(async () => {
      result.current.updatePreferences({ experimentalFeatures: { enableAgents: true } });
      result.current.updatePreferences({ experimentalFeatures: { enableArtifacts: true } });
    });

    expect(updateUserToServer).toHaveBeenCalledTimes(2);
    expect(warn).not.toHaveBeenCalled();
    expect(mockToastError).not.toHaveBeenCalled();

    warn.mockRestore();
  });

  it('keeps the first toggle in the second write instead of dropping it', async () => {
    vi.mocked(updateUserToServer).mockResolvedValue({});

    const { result } = renderHook(() => useUserSettings(), { wrapper: makeWrapper() });

    await act(async () => {
      result.current.updatePreferences({ experimentalFeatures: { enableAgents: true } });
      result.current.updatePreferences({ experimentalFeatures: { enableArtifacts: true } });
    });

    // The second write waits for the first and builds its payload from the store the first
    // left, so it carries both toggles.
    const secondPayload = vi.mocked(updateUserToServer).mock.calls[1][1] as {
      preferences: { experimentalFeatures: Record<string, boolean> };
    };
    expect(secondPayload.preferences.experimentalFeatures.enableArtifacts).toBe(true);
    expect(secondPayload.preferences.experimentalFeatures.enableAgents).toBe(true);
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
    const { result } = renderHook(() => useUserSettings(), { wrapper: makeWrapper() });

    await act(async () => {
      void result.current.updatePreferences({ language: 'fr' });
    });

    expect(mockToastError).toHaveBeenCalledTimes(1);
    expect(mockToastError.mock.calls[0][0]).toMatch(/language/i);
    expect(useLanguage.getState().language).toBe('en');
  });

  // Restoring the language must not look like a fresh user edit, or the rollback writes
  // itself back to the server (and can fail, and toast, forever).
  it('does not write the restored language back to the server', async () => {
    vi.mocked(updateUserToServer).mockRejectedValue(axiosError(500));
    const { result } = renderHook(() => useUserSettings(), { wrapper: makeWrapper() });

    await act(async () => {
      void result.current.updatePreferences({ language: 'fr' });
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

    const { result } = renderHook(() => useUserSettings(), { wrapper: makeWrapper() });

    await act(async () => {
      void result.current.updatePreferences({ language: 'fr' });
    });
    await act(async () => {
      void result.current.updatePreferences({ language: 'de' });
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
    const { result } = renderHook(() => useUserSettings(), { wrapper: makeWrapper() });

    await act(async () => {
      void result.current.updatePreferences({ language: 'en' });
    });

    expect(useLanguage.getState().language).toBe('en');
    expect(updateUserToServer).toHaveBeenCalledTimes(1);
    expect(vi.mocked(updateUserToServer).mock.calls[0][1]).toMatchObject({ preferences: { language: 'en' } });
  });

  // identify is reseeded from the store on reload, so a stale store value reverts the pick.
  it('writes the new language through to the useUser store', async () => {
    const { result } = renderHook(() => useUserSettings(), { wrapper: makeWrapper() });

    await act(async () => {
      void result.current.updatePreferences({ language: 'en' });
    });

    expect(storedPrefs().language).toBe('en');
  });

  it('restores the store language too when the write fails', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.mocked(updateUserToServer).mockRejectedValue(axiosError(500));
    const { result } = renderHook(() => useUserSettings(), { wrapper: makeWrapper() });

    await act(async () => {
      void result.current.updatePreferences({ language: 'en' });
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

  it('clears an ended temporary change from the cached setting', () => {
    const client = new QueryClient();
    renderHook(() => useUserSettings(), { wrapper: makeWrapper(client) });

    act(() => adminSettingsCallback()('write', { id: 's1', settingName: 'EnableMementos', settingValue: false }));

    // The cache merges the write into the cached row, so the field has to be sent as null, not left out.
    expect(updateAllQueryData).toHaveBeenCalledWith(
      client,
      'adminsettings',
      'write',
      expect.objectContaining({ id: 's1', settingValue: false, temporaryChange: null })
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

describe('UserSettingsContext - quick preference saves: one at a time, last pick wins', () => {
  type Settings = ReturnType<typeof useUserSettings>;
  type Saved = Awaited<ReturnType<Settings['updatePreferences']>>;
  type HeldWrite = {
    preferences: Record<string, unknown>;
    rerunTelemetryDeletion?: boolean;
    settled: boolean;
    resolve: (response?: unknown) => void;
    reject: (error: unknown) => void;
  };

  let writes: HeldWrite[];
  let seen: TextSize[];
  let inFlight: number;
  let maxInFlight: number;

  beforeEach(() => {
    vi.clearAllMocks();
    resetStores();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    useUser.setState({ currentUser: { id: 'u1', preferences: { experimentalFeatures: {}, textSize: 150 } } });
    writes = [];
    seen = [];
    inFlight = 0;
    maxInFlight = 0;
    // Every save stays in flight until the test settles it, like PUTs still on the wire.
    vi.mocked(updateUserToServer).mockImplementation(
      (_userId, body) =>
        new Promise((resolve, reject) => {
          inFlight += 1;
          maxInFlight = Math.max(maxInFlight, inFlight);
          const write: HeldWrite = {
            preferences: body.preferences as Record<string, unknown>,
            rerunTelemetryDeletion: body.rerunTelemetryDeletion,
            settled: false,
            resolve: response => {
              write.settled = true;
              inFlight -= 1;
              resolve(response ?? {});
            },
            reject: error => {
              write.settled = true;
              inFlight -= 1;
              reject(error);
            },
          };
          writes.push(write);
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

  const textSizes = () => writes.map(write => write.preferences.textSize);

  // What TextSizeStepper does on a click: step from the size on screen and save it.
  function click(result: { current: Settings }, direction: 'smaller' | 'larger') {
    act(() => {
      const target = stepTextSize(result.current.settings.textSize, direction);
      if (target !== null) void result.current.updatePreferences({ textSize: target });
    });
  }

  function save(result: { current: Settings }, diff: Parameters<Settings['updatePreferences']>[0]) {
    act(() => {
      void result.current.updatePreferences(diff);
    });
  }

  // A `users` socket push: the server's preferences as of the save it reports.
  function serverEcho(preferences: Record<string, unknown>) {
    act(() => {
      useUser.setState({ currentUser: { ...storedUser(), preferences: { experimentalFeatures: {}, ...preferences } } });
    });
  }

  async function settle(index: number, outcome?: { error?: unknown; response?: unknown }) {
    await act(async () => {
      if (outcome?.error) writes[index].reject(outcome.error);
      else writes[index].resolve(outcome?.response);
    });
  }

  it('sends four quick Smaller clicks from 150 as two saves, 90 only once 125 has settled', async () => {
    const result = renderSettings();

    for (let i = 0; i < 4; i++) click(result, 'smaller');
    expect(textSizes()).toEqual([125]);
    expect(result.current.settings.textSize).toBe(90);
    const afterLastClick = seen.length;

    await settle(0);
    expect(textSizes()).toEqual([125, 90]);
    // The 125 save's echo lands while the 90 save is still on the wire.
    serverEcho({ textSize: 125 });
    await settle(1);
    serverEcho({ textSize: 90 });

    expect(seen.slice(afterLastClick)).not.toContain(125);
    expect(result.current.settings.textSize).toBe(90);
    expect(storedPrefs().textSize).toBe(90);
    expect(maxInFlight).toBe(1);
  });

  it('lands quick Larger clicks from 90 on 150 when more clicks queue behind a save in flight', async () => {
    useUser.setState({ currentUser: { id: 'u1', preferences: { experimentalFeatures: {}, textSize: 90 } } });
    const result = renderSettings();

    for (let i = 0; i < 3; i++) click(result, 'larger');
    const afterThirdClick = seen.length;
    await settle(0);
    serverEcho({ textSize: 100 });
    expect(result.current.settings.textSize).toBe(125);

    click(result, 'larger');
    await settle(1);
    serverEcho({ textSize: 125 });
    await settle(2);
    serverEcho({ textSize: 150 });

    expect(textSizes()).toEqual([100, 125, 150]);
    expect(seen.slice(afterThirdClick)).not.toContain(100);
    expect(result.current.settings.textSize).toBe(150);
    expect(maxInFlight).toBe(1);
  });

  it('never has two saves in flight across a burst that mixes keys', async () => {
    const result = renderSettings();

    click(result, 'smaller');
    save(result, { showDebug: true });
    save(result, { experimentalFeatures: { enableAgents: true } });
    click(result, 'smaller');
    await settle(0);
    click(result, 'smaller');
    save(result, { showDebug: false });
    while (writes.some(write => !write.settled)) {
      await settle(writes.findIndex(write => !write.settled));
    }

    expect(maxInFlight).toBe(1);
    expect(writes).toHaveLength(3);
    const last = writes[2].preferences;
    expect(last.textSize).toBe(100);
    expect(last.showDebug).toBe(false);
    expect(last.experimentalFeatures).toEqual({ enableAgents: true });
    expect(storedPrefs().textSize).toBe(100);
  });

  it('sends the queued pick when the save in flight fails, and keeps it on screen', async () => {
    const result = renderSettings();

    for (let i = 0; i < 3; i++) click(result, 'smaller');
    const afterThirdClick = seen.length;
    await settle(0, { error: axiosError(500) });

    expect(textSizes()).toEqual([125, 100]);
    expect(result.current.settings.textSize).toBe(100);

    await settle(1);
    serverEcho({ textSize: 100 });
    expect(seen.slice(afterThirdClick)).toEqual(expect.not.arrayContaining([150, 125]));
    expect(result.current.settings.textSize).toBe(100);
    expect(storedPrefs().textSize).toBe(100);
  });

  it('resolves a caller with undefined when its save fails', async () => {
    const result = renderSettings();
    let saved: Saved = { telemetryDeletion: undefined };

    act(() => {
      void result.current.updatePreferences({ textSize: 125 }).then(value => {
        saved = value;
      });
    });
    await settle(0, { error: axiosError(500) });

    expect(saved).toBeUndefined();
  });

  it('returns to the server value when the latest save fails', async () => {
    const result = renderSettings();

    for (let i = 0; i < 3; i++) click(result, 'smaller');
    await settle(0);
    serverEcho({ textSize: 125 });
    expect(result.current.settings.textSize).toBe(100);

    await settle(1, { error: axiosError(500) });

    expect(textSizes()).toEqual([125, 100]);
    expect(result.current.settings.textSize).toBe(125);
    expect(mockToastError).toHaveBeenCalledTimes(1);
  });

  it('carries the queued size in a save of another key made behind it', async () => {
    const result = renderSettings();

    click(result, 'smaller');
    click(result, 'smaller');
    serverEcho({ textSize: 125 });
    save(result, { showDebug: true });
    save(result, { experimentalFeatures: { enableAgents: true } });
    expect(writes).toHaveLength(1);

    await settle(0);

    expect(writes).toHaveLength(2);
    expect(writes[1].preferences).toMatchObject({
      textSize: 110,
      showDebug: true,
      experimentalFeatures: { enableAgents: true },
    });
  });

  // The final echo can be slow or missing (a silent socket). The store seeds identify and the
  // next save, so the saved size must be in it, not the older echo's.
  it('puts the saved size back in the store when the last echo seen is an older one', async () => {
    const result = renderSettings();

    click(result, 'smaller');
    click(result, 'smaller');
    await settle(0);
    serverEcho({ textSize: 125 });
    await settle(1);

    expect(storedPrefs().textSize).toBe(110);
    expect(result.current.settings.textSize).toBe(110);
    save(result, { showDebug: true });
    expect(writes[2].preferences.textSize).toBe(110);
  });

  it('still applies a server push for a key with no pending write', async () => {
    const result = renderSettings();

    click(result, 'smaller');
    // Another tab turns debug on; its push still carries the size from before this tab's click.
    serverEcho({ textSize: 150, showDebug: true });

    expect(result.current.settings.showDebug).toBe(true);
    expect(result.current.settings.textSize).toBe(125);

    await settle(0);
    serverEcho({ textSize: 125, showDebug: true });
    expect(result.current.settings.textSize).toBe(125);
  });

  // A pick queued behind a save stays pending when that save settles: the echo of the save
  // ahead is older than the pick on screen, even when the pick is the size the page loaded with.
  it('holds a size picked back while the save ahead of it settles', async () => {
    const result = renderSettings();

    click(result, 'smaller');
    click(result, 'larger');
    expect(textSizes()).toEqual([125]);

    await settle(0);
    serverEcho({ textSize: 125 });
    expect(textSizes()).toEqual([125, 150]);
    expect(result.current.settings.textSize).toBe(150);

    await settle(1);
    serverEcho({ textSize: 150 });
    expect(result.current.settings.textSize).toBe(150);
  });

  it('keeps a telemetry re-run save to itself, in call order', async () => {
    const result = renderSettings();
    let telemetrySaved: Saved;

    click(result, 'smaller');
    click(result, 'smaller');
    act(() => {
      void result.current
        .updatePreferences({ contextTelemetryLevel: 'none' }, { rerunTelemetryDeletion: true })
        .then(saved => {
          telemetrySaved = saved;
        });
    });
    click(result, 'smaller');
    await settle(0);
    await settle(1);
    await settle(2, { response: { telemetryDeletion: { verified: true } } });
    await settle(3);

    expect(writes.map(write => write.rerunTelemetryDeletion ?? false)).toEqual([false, false, true, false]);
    expect(writes[1].preferences.contextTelemetryLevel).not.toBe('none');
    expect(writes[2].preferences.contextTelemetryLevel).toBe('none');
    expect(textSizes()).toEqual([125, 110, 110, 100]);
    expect(telemetrySaved!).toEqual({ telemetryDeletion: { verified: true } });
    expect(maxInFlight).toBe(1);
  });

  it('resolves each caller with the result of the save that carried its pick', async () => {
    const result = renderSettings();
    const results: Saved[] = [];

    act(() => {
      ([125, 110, 100] as const).forEach((size, index) => {
        void result.current.updatePreferences({ textSize: size }).then(saved => {
          results[index] = saved;
        });
      });
    });
    await settle(0, { response: { telemetryDeletion: { verified: true } } });
    expect(results).toEqual([{ telemetryDeletion: { verified: true } }]);

    await settle(1, { response: { telemetryDeletion: { verified: false, remainingCount: 1 } } });
    const second = { telemetryDeletion: { verified: false, remainingCount: 1 } };
    expect(results).toEqual([{ telemetryDeletion: { verified: true } }, second, second]);
  });

  it('keeps a saved toggle in the save queued behind it when an older update lands with the response', async () => {
    const result = renderSettings();

    save(result, { experimentalFeatures: { enableAgents: true } });
    save(result, { showDebug: true });
    await act(async () => {
      writes[0].resolve();
      // A push from before the toggle, handled before the response is.
      useUser.setState({ currentUser: { ...storedUser(), preferences: { experimentalFeatures: {}, textSize: 150 } } });
    });

    expect(writes).toHaveLength(2);
    expect(writes[1].preferences).toMatchObject({ showDebug: true, experimentalFeatures: { enableAgents: true } });
  });

  it('puts a saved toggle back in the store when an older echo lands while it is in flight', async () => {
    const result = renderSettings();

    save(result, { experimentalFeatures: { enableAgents: true } });
    serverEcho({ textSize: 150 });
    await settle(0);

    expect(storedFeatures().enableAgents).toBe(true);
    expect(result.current.rawExperimentalPreferences.enableAgents).toBe(true);
    save(result, { showDebug: true });
    expect(writes[1].preferences).toMatchObject({ showDebug: true, experimentalFeatures: { enableAgents: true } });
  });

  it('lets a queued toggle of the same feature win over the saved one it follows', async () => {
    const result = renderSettings();

    save(result, { experimentalFeatures: { enableAgents: true, enableLattice: true } });
    save(result, { experimentalFeatures: { enableAgents: false } });
    serverEcho({ textSize: 150 });
    await settle(0);

    expect(writes).toHaveLength(2);
    expect(writes[1].preferences.experimentalFeatures).toEqual({ enableAgents: false, enableLattice: true });
    expect(storedFeatures()).toEqual({ enableAgents: false, enableLattice: true });
    expect(result.current.rawExperimentalPreferences.enableAgents).toBe(false);
  });

  // The server holds the first save's value, so a failed save after it rolls back to that value,
  // not to the older update in the store, and the next save of any key carries it.
  it.each([
    ['after the save ahead settles', false],
    ['before the save ahead settles', true],
  ])('keeps a saved toggle when the queued flip of it fails and an older update lands %s', async (_when, echoFirst) => {
    const result = renderSettings();

    save(result, { experimentalFeatures: { enableAgents: true } });
    save(result, { experimentalFeatures: { enableAgents: false } });
    if (echoFirst) serverEcho({ textSize: 150 });
    await settle(0);
    if (!echoFirst) serverEcho({ textSize: 150 });
    await settle(1, { error: axiosError(500) });

    expect(writes[1].preferences.experimentalFeatures).toEqual({ enableAgents: false });
    expect(storedFeatures().enableAgents).toBe(true);
    expect(result.current.rawExperimentalPreferences.enableAgents).toBe(true);
    expect(result.current.settings.experimentalFeatures.enableAgents).toBe(true);
    save(result, { showDebug: true });
    expect(writes[2].preferences).toMatchObject({ showDebug: true, experimentalFeatures: { enableAgents: true } });
  });

  it.each([
    ['after the save ahead settles', false],
    ['before the save ahead settles', true],
  ])(
    'keeps a saved size when the queued save of a newer size fails and an older echo lands %s',
    async (_when, echoFirst) => {
      const result = renderSettings();

      click(result, 'smaller');
      click(result, 'smaller');
      if (echoFirst) serverEcho({ textSize: 150 });
      await settle(0);
      if (!echoFirst) serverEcho({ textSize: 150 });
      await settle(1, { error: axiosError(500) });

      expect(textSizes()).toEqual([125, 110]);
      expect(storedPrefs().textSize).toBe(125);
      expect(result.current.settings.textSize).toBe(125);
      save(result, { showDebug: true });
      expect(writes[2].preferences).toMatchObject({ showDebug: true, textSize: 125 });
    }
  );

  it('restores a size saved two saves back when a later save of it fails under an older echo', async () => {
    const result = renderSettings();

    click(result, 'smaller');
    save(result, { showDebug: true });
    await settle(0);
    await settle(1);
    click(result, 'smaller');
    serverEcho({ textSize: 150 });
    await settle(2, { error: axiosError(500) });

    expect(textSizes()).toEqual([125, 125, 110]);
    expect(storedPrefs().textSize).toBe(125);
    expect(result.current.settings.textSize).toBe(125);
  });

  it('keeps a push for another key that lands while the failing save is in flight', async () => {
    const result = renderSettings();

    click(result, 'smaller');
    click(result, 'smaller');
    await settle(0);
    // Another tab turns debug on; its push still carries the size the first save confirmed.
    serverEcho({ textSize: 125, showDebug: true });
    await settle(1, { error: axiosError(500) });

    expect(storedPrefs()).toMatchObject({ textSize: 125, showDebug: true });
    expect(result.current.settings.showDebug).toBe(true);
  });

  it('leaves a new account alone when the save in flight from the old one fails', async () => {
    const result = renderSettings();

    click(result, 'smaller');
    click(result, 'smaller');
    await settle(0);
    act(() => {
      useUser.setState({ currentUser: { id: 'u2', preferences: { experimentalFeatures: {}, textSize: 90 } } });
    });
    await settle(1, { error: axiosError(500) });

    expect(storedUser().id).toBe('u2');
    expect(storedPrefs().textSize).toBe(90);
  });

  it("does not restore one account's saved value into another account's failed save", async () => {
    const result = renderSettings();

    click(result, 'smaller');
    await settle(0);
    act(() => {
      useUser.setState({ currentUser: { id: 'u2', preferences: { experimentalFeatures: {}, textSize: 90 } } });
    });
    click(result, 'larger');
    await settle(1, { error: axiosError(500) });

    expect(writes[1].preferences.textSize).toBe(100);
    expect(storedPrefs().textSize).toBe(90);
    expect(result.current.settings.textSize).toBe(90);
  });

  // Server write times: the update response and a `users` push both carry the document's updatedAt.
  const at = (second: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, second)).toISOString();

  // A `users` push with the server write time it reports.
  function serverPush(preferences: Record<string, unknown>, updatedAt: string) {
    act(() => {
      useUser.setState({
        currentUser: { ...storedUser(), updatedAt, preferences: { experimentalFeatures: {}, ...preferences } },
      });
    });
  }

  it.each([
    ['between the saves', false],
    ['while the failing save is in flight', true],
  ])(
    'restores a size another tab saved since this tab last saved it when the next save fails (push lands %s)',
    async (_when, pushInFlight) => {
      useUser.setState({ currentUser: { id: 'u1', preferences: { experimentalFeatures: {}, textSize: 100 } } });
      const result = renderSettings();

      click(result, 'larger');
      await settle(0, { response: { updatedAt: at(1) } });
      if (!pushInFlight) serverPush({ textSize: 125 }, at(2));
      save(result, { textSize: 150 });
      if (pushInFlight) serverPush({ textSize: 125 }, at(2));
      await settle(1, { error: axiosError(500) });

      expect(textSizes()).toEqual([110, 150]);
      expect(storedPrefs().textSize).toBe(125);
      expect(result.current.settings.textSize).toBe(125);
      save(result, { showDebug: true });
      expect(writes[2].preferences).toMatchObject({ showDebug: true, textSize: 125 });
    }
  );

  it.each([
    ['between the saves', false, true],
    ['while the failing save is in flight', true, false],
  ])(
    'restores a toggle another tab flipped since this tab last saved it when the next save fails (push lands %s)',
    async (_when, pushInFlight, pick) => {
      const result = renderSettings();

      save(result, { experimentalFeatures: { enableAgents: true } });
      await settle(0, { response: { updatedAt: at(1) } });
      if (!pushInFlight) serverPush({ experimentalFeatures: { enableAgents: false } }, at(2));
      save(result, { experimentalFeatures: { enableAgents: pick } });
      if (pushInFlight) serverPush({ experimentalFeatures: { enableAgents: false } }, at(2));
      await settle(1, { error: axiosError(500) });

      expect(storedFeatures().enableAgents).toBe(false);
      expect(result.current.rawExperimentalPreferences.enableAgents).toBe(false);
      expect(result.current.settings.experimentalFeatures.enableAgents).toBe(false);
      save(result, { showDebug: true });
      expect(writes[2].preferences).toMatchObject({ showDebug: true, experimentalFeatures: { enableAgents: false } });
    }
  );

  it('still restores the saved size under an echo written before that save', async () => {
    const result = renderSettings();

    click(result, 'smaller');
    await settle(0, { response: { updatedAt: at(2) } });
    serverPush({ textSize: 150 }, at(1));
    save(result, { textSize: 110 });
    await settle(1, { error: axiosError(500) });

    expect(storedPrefs().textSize).toBe(125);
    expect(result.current.settings.textSize).toBe(125);
  });

  it("does not let another account's newer copy replace this account's saved size", async () => {
    const result = renderSettings();

    click(result, 'smaller');
    await settle(0, { response: { updatedAt: at(1) } });
    act(() => {
      useUser.setState({ currentUser: { id: 'u2', updatedAt: at(5), preferences: { textSize: 90 } } });
    });
    act(() => {
      useUser.setState({ currentUser: { id: 'u1', preferences: { experimentalFeatures: {}, textSize: 150 } } });
    });
    save(result, { textSize: 110 });
    await settle(1, { error: axiosError(500) });

    expect(storedPrefs().textSize).toBe(125);
  });

  it('keeps the newer pushed size when an older echo lands after it and the next save fails', async () => {
    useUser.setState({ currentUser: { id: 'u1', preferences: { experimentalFeatures: {}, textSize: 100 } } });
    const result = renderSettings();

    click(result, 'larger');
    await settle(0, { response: { updatedAt: at(1) } });
    serverPush({ textSize: 125 }, at(3));
    save(result, { textSize: 150 });
    serverPush({ textSize: 100 }, at(0));
    await settle(1, { error: axiosError(500) });

    expect(storedPrefs().textSize).toBe(125);
    expect(result.current.settings.textSize).toBe(125);
  });

  it('keeps a size another tab saved after this save when its push lands before the response', async () => {
    useUser.setState({ currentUser: { id: 'u1', preferences: { experimentalFeatures: {}, textSize: 100 } } });
    const result = renderSettings();

    click(result, 'larger');
    await settle(0, { response: { updatedAt: at(1) } });
    save(result, { textSize: 150 });
    serverPush({ textSize: 125 }, at(3));
    await settle(1, { response: { updatedAt: at(2) } });

    expect(storedPrefs().textSize).toBe(125);
    expect(result.current.settings.textSize).toBe(125);
    save(result, { textSize: 90 });
    await settle(2, { error: axiosError(500) });
    expect(storedPrefs().textSize).toBe(125);
  });

  it('shows a toggle another tab flipped after this save when its push lands before the response', async () => {
    const result = renderSettings();

    save(result, { experimentalFeatures: { enableAgents: true } });
    serverPush({ experimentalFeatures: { enableAgents: false } }, at(3));
    expect(result.current.rawExperimentalPreferences.enableAgents).toBe(true);
    await settle(0, { response: { updatedAt: at(2) } });

    expect(storedFeatures().enableAgents).toBe(false);
    expect(result.current.rawExperimentalPreferences.enableAgents).toBe(false);
    expect(result.current.settings.experimentalFeatures.enableAgents).toBe(false);
  });

  it('keeps a size another tab saved before the first response arrives when the next save fails', async () => {
    useUser.setState({ currentUser: { id: 'u1', preferences: { experimentalFeatures: {}, textSize: 100 } } });
    const result = renderSettings();

    click(result, 'larger');
    serverPush({ textSize: 125 }, at(2));
    await settle(0, { response: { updatedAt: at(1) } });
    save(result, { textSize: 150 });
    await settle(1, { error: axiosError(500) });

    expect(storedPrefs().textSize).toBe(125);
    expect(result.current.settings.textSize).toBe(125);
    save(result, { showDebug: true });
    expect(textSizes()).toEqual([110, 150, 125]);
    expect(writes[2].preferences).toMatchObject({ showDebug: true, textSize: 125 });
  });

  it('keeps a toggle another tab flipped before the first response arrives when the next save fails', async () => {
    const result = renderSettings();

    save(result, { experimentalFeatures: { enableAgents: true } });
    serverPush({ experimentalFeatures: { enableAgents: false } }, at(2));
    await settle(0, { response: { updatedAt: at(1) } });
    save(result, { experimentalFeatures: { enableAgents: true } });
    await settle(1, { error: axiosError(500) });

    expect(storedFeatures().enableAgents).toBe(false);
    expect(result.current.rawExperimentalPreferences.enableAgents).toBe(false);
    expect(result.current.settings.experimentalFeatures.enableAgents).toBe(false);
    save(result, { showDebug: true });
    expect(writes[2].preferences).toMatchObject({ showDebug: true, experimentalFeatures: { enableAgents: false } });
  });

  it('keeps the newer pushed size over an older echo when both land before the first response', async () => {
    useUser.setState({ currentUser: { id: 'u1', preferences: { experimentalFeatures: {}, textSize: 100 } } });
    const result = renderSettings();

    click(result, 'larger');
    serverPush({ textSize: 125 }, at(3));
    serverPush({ textSize: 100 }, at(2));
    await settle(0, { response: { updatedAt: at(1) } });
    save(result, { textSize: 150 });
    await settle(1, { error: axiosError(500) });

    expect(storedPrefs().textSize).toBe(125);
  });

  // Without a write time on the response the two cannot be ordered, so this tab's save stays the baseline.
  it('keeps the saved size when its response has no write time, even after a timed push', async () => {
    useUser.setState({ currentUser: { id: 'u1', preferences: { experimentalFeatures: {}, textSize: 100 } } });
    const result = renderSettings();

    click(result, 'larger');
    serverPush({ textSize: 125 }, at(2));
    await settle(0, { response: {} });
    save(result, { textSize: 150 });
    await settle(1, { error: axiosError(500) });

    expect(storedPrefs().textSize).toBe(110);
  });

  it("takes this account's newer copy after another account's copy written later", async () => {
    useUser.setState({ currentUser: { id: 'u1', preferences: { experimentalFeatures: {}, textSize: 100 } } });
    const result = renderSettings();

    click(result, 'larger');
    await settle(0, { response: { updatedAt: at(1) } });
    act(() => {
      useUser.setState({ currentUser: { id: 'u2', updatedAt: at(5), preferences: { textSize: 90 } } });
    });
    act(() => {
      useUser.setState({
        currentUser: { id: 'u1', updatedAt: at(2), preferences: { experimentalFeatures: {}, textSize: 125 } },
      });
    });
    save(result, { textSize: 150 });
    await settle(1, { error: axiosError(500) });

    expect(storedPrefs().textSize).toBe(125);
  });

  it("never takes this tab's unsaved copy for a server value, whatever write time it carries", async () => {
    useUser.setState({ currentUser: { id: 'u1', preferences: { experimentalFeatures: {}, textSize: 100 } } });
    const result = renderSettings();

    click(result, 'larger');
    await settle(0, { response: { updatedAt: at(1) } });
    save(result, { textSize: 150 });
    // The store copy holding the unsaved 150 is re-stamped with a later write time.
    act(() => {
      useUser.setState({ currentUser: { ...storedUser(), updatedAt: at(3) } });
    });
    await settle(1, { error: axiosError(500) });

    expect(storedPrefs().textSize).toBe(110);
    expect(result.current.settings.textSize).toBe(110);
  });

  it("never takes the language write's copy for a server value, whatever write time it carries", async () => {
    const result = renderSettings();

    save(result, { language: 'fr' });
    await settle(0, { response: { updatedAt: at(1) } });
    save(result, { language: 'de' });
    expect(storedPrefs().language).toBe('de');
    act(() => {
      useUser.setState({ currentUser: { ...storedUser(), updatedAt: at(3) } });
    });
    await settle(1, { error: axiosError(500) });

    expect(storedPrefs().language).toBe('fr');
    expect(useLanguage.getState().language).toBe('fr');
  });

  it('keeps a size another tab saved when an older copy lands after it and before the save succeeds', async () => {
    useUser.setState({ currentUser: { id: 'u1', preferences: { experimentalFeatures: {}, textSize: 100 } } });
    const result = renderSettings();

    click(result, 'larger');
    serverPush({ textSize: 125 }, at(3));
    serverPush({ textSize: 100 }, at(1));
    await settle(0, { response: { updatedAt: at(2) } });

    expect(storedPrefs().textSize).toBe(125);
    expect(result.current.settings.textSize).toBe(125);
    save(result, { showDebug: true });
    expect(textSizes()).toEqual([110, 125]);
    expect(writes[1].preferences).toMatchObject({ showDebug: true, textSize: 125 });
  });

  it('keeps a toggle another tab flipped when an older copy lands after it and before the save succeeds', async () => {
    const result = renderSettings();

    save(result, { experimentalFeatures: { enableAgents: true } });
    serverPush({ experimentalFeatures: { enableAgents: false } }, at(3));
    serverPush({}, at(1));
    await settle(0, { response: { updatedAt: at(2) } });

    expect(storedFeatures().enableAgents).toBe(false);
    expect(result.current.rawExperimentalPreferences.enableAgents).toBe(false);
    expect(result.current.settings.experimentalFeatures.enableAgents).toBe(false);
    save(result, { showDebug: true });
    expect(writes[1].preferences).toMatchObject({ showDebug: true, experimentalFeatures: { enableAgents: false } });
  });

  it('keeps the saved size when the only other copy was written before the save', async () => {
    useUser.setState({ currentUser: { id: 'u1', preferences: { experimentalFeatures: {}, textSize: 100 } } });
    const result = renderSettings();

    click(result, 'larger');
    serverPush({ textSize: 125 }, at(1));
    await settle(0, { response: { updatedAt: at(2) } });

    expect(storedPrefs().textSize).toBe(110);
    expect(result.current.settings.textSize).toBe(110);
    save(result, { showDebug: true });
    expect(writes[1].preferences).toMatchObject({ showDebug: true, textSize: 110 });
  });

  it("keeps another tab's size that the save reply already holds", async () => {
    useUser.setState({ currentUser: { id: 'u1', preferences: { experimentalFeatures: {}, textSize: 100 } } });
    const result = renderSettings();

    click(result, 'larger');
    // The other tab wrote between this write and the re-read that dates the reply.
    serverPush({ textSize: 125 }, at(2));
    await settle(0, { response: { updatedAt: at(2), preferences: { experimentalFeatures: {}, textSize: 125 } } });

    expect(storedPrefs().textSize).toBe(125);
    expect(result.current.settings.textSize).toBe(125);
    save(result, { showDebug: true });
    expect(writes[1].preferences).toMatchObject({ showDebug: true, textSize: 125 });
  });

  it.each<{ by: string; newerPushes: Array<[number, number]>; expected: number }>([
    { by: 'this save', newerPushes: [], expected: 110 },
    { by: "another tab's later save", newerPushes: [[125, 3]], expected: 125 },
  ])(
    'sends the size $by confirmed, not an older copy that lands once no save is in flight',
    async ({ newerPushes, expected }) => {
      useUser.setState({ currentUser: { id: 'u1', preferences: { experimentalFeatures: {}, textSize: 100 } } });
      const result = renderSettings();

      click(result, 'larger');
      await settle(0, { response: { updatedAt: at(2) } });
      for (const [textSize, second] of newerPushes) serverPush({ textSize }, at(second));
      serverPush({ textSize: 100 }, at(1));
      save(result, { showDebug: true });

      expect(writes[1].preferences).toMatchObject({ showDebug: true, textSize: expected });
    }
  );

  it('sends the confirmed size with a language change made after an older copy lands', async () => {
    useUser.setState({ currentUser: { id: 'u1', preferences: { experimentalFeatures: {}, textSize: 100 } } });
    const result = renderSettings();

    click(result, 'larger');
    await settle(0, { response: { updatedAt: at(2) } });
    serverPush({ textSize: 100 }, at(1));
    save(result, { language: 'fr' });

    expect(writes[1].preferences).toMatchObject({ language: 'fr', textSize: 110 });
  });

  it('sends the size still in flight with a language change, not the older confirmed one', async () => {
    useUser.setState({
      currentUser: { id: 'u1', updatedAt: at(0), preferences: { experimentalFeatures: {}, textSize: 100 } },
    });
    const result = renderSettings();

    click(result, 'larger');
    await settle(0, { response: { updatedAt: at(1) } });
    click(result, 'larger');
    save(result, { language: 'fr' });
    expect(textSizes()).toEqual([110, 125]);
    await settle(1, { response: { updatedAt: at(2) } });

    expect(textSizes()).toEqual([110, 125, 125]);
    expect(writes[2].preferences).toMatchObject({ language: 'fr', textSize: 125 });
  });

  it.each([
    ['text size', { textSize: 125 as TextSize }],
    ['experimental toggle', { experimentalFeatures: { enableAgents: true } }],
  ])('sends a language change after the %s save in flight, carrying that pick', async (_name, diff) => {
    const result = renderSettings();

    save(result, diff);
    serverPush({ textSize: 150 }, at(1));
    save(result, { language: 'fr' });
    expect(writes).toHaveLength(1);
    expect(useLanguage.getState().language).toBe('fr');
    await settle(0, { response: { updatedAt: at(2) } });

    expect(writes).toHaveLength(2);
    expect(writes[1].preferences).toMatchObject({ language: 'fr', ...diff });
    await settle(1, { response: { updatedAt: at(3) } });
    expect(storedPrefs()).toMatchObject({ language: 'fr', ...diff });
    expect(maxInFlight).toBe(1);
  });

  it('keeps a pending settings save ahead of a language pick after the controls remount', async () => {
    function SaveButton({ diff }: { diff: Parameters<Settings['updatePreferences']>[0] }) {
      const { updatePreferences } = useUserSettings();
      return <button onClick={() => void updatePreferences(diff)}>Save</button>;
    }

    const view = render(<SaveButton key="text-size" diff={{ textSize: 125 }} />, { wrapper: makeWrapper() });
    fireEvent.click(view.getByRole('button', { name: 'Save' }));
    view.rerender(<SaveButton key="language" diff={{ language: 'fr' }} />);
    fireEvent.click(view.getByRole('button', { name: 'Save' }));

    expect(writes).toHaveLength(1);
    await settle(0);
    expect(writes[1].preferences).toMatchObject({ language: 'fr', textSize: 125 });
    await settle(1);
    expect(storedPrefs()).toMatchObject({ language: 'fr', textSize: 125 });
    expect(maxInFlight).toBe(1);
  });

  it('keeps and sends a second language pick when the save of the first fails', async () => {
    useUser.setState({ currentUser: { id: 'u1', preferences: { experimentalFeatures: {}, language: 'ja' } } });
    useLanguage.setState({ language: 'ja' });
    const result = renderSettings();

    save(result, { language: 'fr' });
    save(result, { language: 'de' });
    await settle(0, { error: axiosError(500) });

    expect(useLanguage.getState().language).toBe('de');
    expect(writes).toHaveLength(2);
    expect(writes[1].preferences.language).toBe('de');
    await settle(1);
    expect(useLanguage.getState().language).toBe('de');
    expect(storedPrefs().language).toBe('de');
    expect(writes).toHaveLength(2);
  });

  it('keeps a later language pick on screen when a telemetry save waits between the two', async () => {
    const result = renderSettings();

    save(result, { language: 'fr' });
    // Never merged with another call, so the second language pick gets a save of its own behind it.
    act(() => {
      void result.current.updatePreferences({ contextTelemetryLevel: 'none' }, { rerunTelemetryDeletion: true });
    });
    save(result, { language: 'de' });
    await settle(0);

    expect(writes).toHaveLength(2);
    expect(useLanguage.getState().language).toBe('de');
    await settle(1);
    await settle(2);
    expect(writes.map(write => write.preferences.language)).toEqual(['fr', 'fr', 'de']);
    expect(useLanguage.getState().language).toBe('de');
    expect(storedPrefs().language).toBe('de');
  });

  it.each(['en', 'zh-TW'])('restores %s when two picks fail and the account has no saved language', async locale => {
    useLanguage.setState({ language: locale });
    const result = renderSettings();

    save(result, { language: 'fr' });
    save(result, { language: 'de' });
    await settle(0, { error: axiosError(500) });
    await settle(1, { error: axiosError(500) });

    expect(useLanguage.getState().language).toBe(locale);
    expect(storedPrefs().language).toBeUndefined();
    expect(writes).toHaveLength(2);
    // The restore must not swallow the next pick.
    save(result, { language: 'es' });
    expect(writes[2].preferences.language).toBe('es');
  });

  it('keeps the picked language when an older push lands during its save', async () => {
    useUser.setState({ currentUser: { id: 'u1', preferences: { experimentalFeatures: {}, language: 'ja' } } });
    useLanguage.setState({ language: 'ja' });
    const result = renderSettings();

    save(result, { language: 'fr' });
    serverPush({ language: 'ko' }, at(1));
    expect(useLanguage.getState().language).toBe('fr');
    await settle(0, { response: { updatedAt: at(2) } });

    expect(useLanguage.getState().language).toBe('fr');
    expect(storedPrefs().language).toBe('fr');
    expect(writes).toHaveLength(1);
  });

  it('saves a pick made in the same render as a server language update', async () => {
    const result = renderSettings();

    act(() => {
      useUser.setState({
        currentUser: { ...storedUser(), updatedAt: at(1), preferences: { language: 'ko' } },
      });
      void result.current.updatePreferences({ language: 'fr' });
    });

    expect(writes).toHaveLength(1);
    expect(writes[0].preferences.language).toBe('fr');
    expect(useLanguage.getState().language).toBe('fr');
    await settle(0, { response: { updatedAt: at(2) } });
    expect(storedPrefs().language).toBe('fr');
  });

  it('keeps the confirmed language in the store and on screen after a delayed server push', async () => {
    const result = renderSettings();

    save(result, { language: 'fr' });
    await settle(0, { response: { updatedAt: at(2) } });
    serverPush({ language: 'ja' }, at(1));

    expect(storedPrefs().language).toBe('fr');
    expect(useLanguage.getState().language).toBe('fr');
    expect(writes).toHaveLength(1);
  });

  it('shows a language another tab saved later once the save in flight settles', async () => {
    const result = renderSettings();

    save(result, { language: 'fr' });
    serverPush({ language: 'de' }, at(3));
    expect(useLanguage.getState().language).toBe('fr');
    await settle(0, { response: { updatedAt: at(2) } });

    expect(useLanguage.getState().language).toBe('de');
    expect(storedPrefs().language).toBe('de');
    expect(writes).toHaveLength(1);
  });

  it.each([
    ['succeeds', undefined],
    ['fails', { error: axiosError(500) }],
  ])("shows the new account's language when the previous account's language save %s", async (_name, outcome) => {
    const result = renderSettings();

    save(result, { language: 'fr' });
    act(() => {
      useUser.setState({ currentUser: { id: 'u2', preferences: { experimentalFeatures: {}, language: 'ja' } } });
    });
    expect(useLanguage.getState().language).toBe('ja');
    await settle(0, outcome);

    expect(useLanguage.getState().language).toBe('ja');
    expect(storedPrefs().language).toBe('ja');
    expect(writes).toHaveLength(1);
  });

  it("discards an old session's queued language even when the same account signs back in", async () => {
    const result = renderSettings();

    save(result, { textSize: 125 });
    save(result, { language: 'fr' });
    act(() => {
      useUser.setState({ currentUser: null });
      useUser.setState({ currentUser: { id: 'u1', preferences: { language: 'ja', textSize: 150 } } });
    });
    save(result, { language: 'de' });
    await settle(0, { response: { updatedAt: at(2) } });

    expect(writes.map(write => write.preferences.language)).toEqual([undefined, 'de']);
    expect(writes[1].preferences.textSize).toBe(150);
    await settle(1, { response: { updatedAt: at(3) } });
    expect(storedPrefs().language).toBe('de');
  });

  it('saves the first pick after a logout during a language save that failed', async () => {
    const result = renderSettings();

    save(result, { language: 'fr' });
    act(() => {
      useUser.setState({ currentUser: null });
    });
    await settle(0, { error: axiosError(500) });
    act(() => {
      useUser.setState({ currentUser: { id: 'u2', preferences: null } });
    });
    save(result, { language: 'de' });

    expect(writes).toHaveLength(2);
    expect(writes[1].preferences.language).toBe('de');
  });

  it('names no single setting when a save merging a language with another pick fails', async () => {
    const result = renderSettings();

    save(result, { textSize: 125 });
    save(result, { textSize: 110 });
    save(result, { language: 'fr' });
    await settle(0);
    await settle(1, { error: axiosError(500) });

    expect(mockToastError.mock.calls[0][0]).toBe('Could not save your preference change. Please try again.');
    expect(useLanguage.getState().language).toBe('en');
  });

  it("does not send this account's confirmed size in another account's save", async () => {
    useUser.setState({ currentUser: { id: 'u1', preferences: { experimentalFeatures: {}, textSize: 100 } } });
    const result = renderSettings();

    click(result, 'larger');
    await settle(0, { response: { updatedAt: at(2) } });
    act(() => {
      useUser.setState({
        currentUser: { id: 'u2', updatedAt: at(1), preferences: { experimentalFeatures: {}, textSize: 90 } },
      });
    });
    save(result, { showDebug: true });

    expect(writes[1].preferences).toMatchObject({ showDebug: true, textSize: 90 });
  });

  it('shows the server toggle again when its save fails after an older push', async () => {
    const result = renderSettings();

    save(result, { experimentalFeatures: { enableAgents: true } });
    serverEcho({ textSize: 150 });
    expect(result.current.rawExperimentalPreferences.enableAgents).toBe(true);
    expect(result.current.settings.experimentalFeatures.enableAgents).toBe(true);
    await settle(0, { error: axiosError(500) });

    expect(storedFeatures().enableAgents).toBeUndefined();
    expect(result.current.rawExperimentalPreferences.enableAgents).toBeUndefined();
    expect(result.current.settings.experimentalFeatures.enableAgents).toBe(false);
  });

  it.each([
    ['after the first click', 1],
    ['after the third click', 3],
  ])('shows and saves the last of three quick toggle clicks when an older push lands %s', async (_when, pushAfter) => {
    const shown: Array<boolean | undefined> = [];
    const result = renderHook(
      () => {
        const value = useUserSettings();
        shown.push(value.rawExperimentalPreferences.enableHearth);
        return value;
      },
      { wrapper: makeWrapper() }
    ).result;
    // What the Beta Features switch does on a click: flip the value on screen and save it.
    const flip = (n: number) => {
      save(result, { experimentalFeatures: { enableHearth: !result.current.rawExperimentalPreferences.enableHearth } });
      if (n === pushAfter) serverEcho({ textSize: 150 });
    };

    flip(1);
    flip(2);
    flip(3);
    const afterClicks = shown.length;
    expect(result.current.settings.experimentalFeatures.enableHearth).toBe(true);
    await settle(0);
    await settle(1);

    expect(
      writes.map(write => (write.preferences.experimentalFeatures as Record<string, boolean>).enableHearth)
    ).toEqual([true, true]);
    expect(new Set(shown.slice(afterClicks - 1))).toEqual(new Set([true]));
    expect(result.current.settings.experimentalFeatures.enableHearth).toBe(true);
    expect(storedFeatures().enableHearth).toBe(true);
  });

  it('still sends the saves behind one that throws, and resolves its caller with undefined', async () => {
    const result = renderSettings();
    const { setCurrentUser } = useUser.getState();
    onTestFinished(() => useUser.setState({ setCurrentUser }));
    useUser.setState({
      setCurrentUser: vi
        .fn()
        .mockImplementationOnce(() => {
          throw new Error('store write failed');
        })
        .mockImplementation(setCurrentUser),
    });
    let first: Promise<Saved> | undefined;

    act(() => {
      first = result.current.updatePreferences({ showDebug: true });
      void result.current.updatePreferences({ textSize: 125 });
    });

    await expect(first).resolves.toBeUndefined();
    await waitFor(() => expect(writes).toHaveLength(1));
    expect(writes[0].preferences.textSize).toBe(125);
  });

  it('drops a queued save when the account changes before its turn', async () => {
    const result = renderSettings();

    click(result, 'smaller');
    click(result, 'smaller');
    act(() => {
      useUser.setState({ currentUser: { id: 'u2', preferences: { experimentalFeatures: {} } } });
    });
    await settle(0);

    expect(writes).toHaveLength(1);
    expect(result.current.settings.textSize).toBe(DEFAULT_TEXT_SIZE);
  });
});
