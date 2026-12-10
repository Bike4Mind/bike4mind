import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';

let storeState: { currentUser: { preferences?: { hiddenSurfaces?: string[] } } | null } = { currentUser: null };
const mockUpdatePreferences = vi.fn((diff: { hiddenSurfaces?: string[] }) => {
  // Mirrors updatePreferences' write-through to the user store.
  storeState = { currentUser: { preferences: { ...storeState.currentUser?.preferences, ...diff } } };
});

vi.mock('@client/app/contexts/UserContext', () => ({
  useUser: (selector: (state: typeof storeState) => unknown) => selector(storeState),
}));

vi.mock('@client/app/contexts/UserSettingsContext', () => ({
  useUserSettings: () => ({ updatePreferences: mockUpdatePreferences }),
}));

import { useHiddenSurfaces } from './useHiddenSurfaces';
import { FIXTURE_WORKSPACE_ID } from '@client/__tests__/fixtures/workspaceSurfaces';

vi.mock(
  '@bike4mind/server-utils/premium-generated/premiumWorkspaceSurfaces.generated',
  () => import('@client/__tests__/fixtures/workspaceSurfaces')
);

const setStored = (hiddenSurfaces?: string[]) => {
  storeState = { currentUser: { preferences: hiddenSurfaces ? { hiddenSurfaces } : {} } };
};

describe('useHiddenSurfaces', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setStored();
  });

  it('reports nothing hidden when the preference is unset', () => {
    const { result } = renderHook(() => useHiddenSurfaces());
    expect(result.current.hiddenSurfaces).toEqual([]);
    expect(result.current.isHidden(FIXTURE_WORKSPACE_ID)).toBe(false);
  });

  it('reports a stored hidden surface', () => {
    setStored([FIXTURE_WORKSPACE_ID]);
    const { result } = renderHook(() => useHiddenSurfaces());
    expect(result.current.isHidden(FIXTURE_WORKSPACE_ID)).toBe(true);
  });

  it('writes the full list when hiding, without duplicating an id already present', () => {
    setStored(['other', FIXTURE_WORKSPACE_ID]);
    const { result } = renderHook(() => useHiddenSurfaces());
    act(() => result.current.setHidden(FIXTURE_WORKSPACE_ID, true));
    expect(mockUpdatePreferences).toHaveBeenCalledWith({ hiddenSurfaces: ['other', FIXTURE_WORKSPACE_ID] });
  });

  it('shows the surface again when unhidden', () => {
    setStored([FIXTURE_WORKSPACE_ID]);
    const { result, rerender } = renderHook(() => useHiddenSurfaces());
    act(() => result.current.setHidden(FIXTURE_WORKSPACE_ID, false));
    expect(mockUpdatePreferences).toHaveBeenCalledWith({ hiddenSurfaces: [] });
    rerender();
    expect(result.current.isHidden(FIXTURE_WORKSPACE_ID)).toBe(false);
  });

  it('ignores the main list and unregistered ids', () => {
    const { result } = renderHook(() => useHiddenSurfaces());
    act(() => {
      result.current.setHidden(null, true);
      result.current.setHidden('some-private-surface', true);
    });
    expect(mockUpdatePreferences).not.toHaveBeenCalled();
  });
});
