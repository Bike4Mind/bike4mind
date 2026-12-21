import { describe, expect, it, vi } from 'vitest';
import { renderHook } from '@testing-library/react';
import { useExploreEnabled } from './useExploreEnabled';

const settings = vi.hoisted(() => ({
  isLoading: false,
  authedSettingsLoaded: true,
  error: null as unknown,
  value: true,
  isAdmin: false,
}));
vi.mock('@client/app/contexts/UserContext', () => ({
  useUser: (select: (state: { currentUser: { isAdmin: boolean } }) => unknown) =>
    select({ currentUser: { isAdmin: settings.isAdmin } }),
}));
vi.mock('@client/app/hooks/useAdminSettingsCache', () => ({
  useAdminSettingsCache: () => ({
    isLoading: settings.isLoading,
    authedSettingsLoaded: settings.authedSettingsLoaded,
    error: settings.error,
    isFeatureEnabled: (key: string) => key === 'EnableExplore' && settings.value,
  }),
}));

const read = (next: Partial<typeof settings>) => {
  Object.assign(
    settings,
    { isLoading: false, authedSettingsLoaded: true, error: null, value: true, isAdmin: false },
    next
  );
  return renderHook(() => useExploreEnabled()).result.current;
};

describe('useExploreEnabled', () => {
  it('follows the EnableExplore setting once settings have loaded', () => {
    expect(read({ value: true })).toEqual({ ready: true, enabled: true, available: true });
    expect(read({ value: false })).toEqual({ ready: true, enabled: false, available: false });
  });

  it('opens the page and switch to admins while the setting is off, but not the nav entry', () => {
    expect(read({ value: false, isAdmin: true })).toEqual({ ready: true, enabled: false, available: true });
  });

  it('stays hidden, and not ready, while settings are still loading', () => {
    expect(read({ isLoading: true, isAdmin: true })).toEqual({ ready: false, enabled: false, available: false });
    expect(read({ authedSettingsLoaded: false })).toEqual({ ready: false, enabled: false, available: false });
  });

  it('settles hidden when settings fail to load', () => {
    expect(read({ authedSettingsLoaded: false, error: new Error('down'), value: false })).toEqual({
      ready: true,
      enabled: false,
      available: false,
    });
  });
});
