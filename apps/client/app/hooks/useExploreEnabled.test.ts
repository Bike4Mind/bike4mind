import { describe, expect, it, vi } from 'vitest';
import { renderHook } from '@testing-library/react';
import { useExploreEnabled } from './useExploreEnabled';

const settings = vi.hoisted(() => ({
  isLoading: false,
  authedSettingsLoaded: true,
  error: null as unknown,
  value: true,
  publicValue: false,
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
    isFeatureEnabled: (key: string) =>
      (key === 'EnableExplore' && settings.value) || (key === 'EnableExplorePublic' && settings.publicValue),
  }),
}));

const read = (next: Partial<typeof settings>) => {
  Object.assign(
    settings,
    { isLoading: false, authedSettingsLoaded: true, error: null, value: true, publicValue: false, isAdmin: false },
    next
  );
  return renderHook(() => useExploreEnabled()).result.current;
};

describe('useExploreEnabled', () => {
  it('follows the EnableExplore setting once settings have loaded', () => {
    expect(read({ value: true })).toEqual({ ready: true, enabled: true, available: true, publicOpen: false });
    expect(read({ value: false })).toEqual({ ready: true, enabled: false, available: false, publicOpen: false });
  });

  it('opens the page and switch to admins while the setting is off, but not the nav entry', () => {
    expect(read({ value: false, isAdmin: true })).toEqual({
      ready: true,
      enabled: false,
      available: true,
      publicOpen: false,
    });
  });

  it('is open to signed-out visitors only while both settings are on', () => {
    expect(read({ value: true, publicValue: true }).publicOpen).toBe(true);
    expect(read({ value: true, publicValue: false }).publicOpen).toBe(false);
    expect(read({ value: false, publicValue: true, isAdmin: true }).publicOpen).toBe(false);
    expect(read({ publicValue: true, authedSettingsLoaded: false }).publicOpen).toBe(false);
  });

  it('stays hidden, and not ready, while settings are still loading', () => {
    expect(read({ isLoading: true, isAdmin: true })).toEqual({
      ready: false,
      enabled: false,
      available: false,
      publicOpen: false,
    });
    expect(read({ authedSettingsLoaded: false })).toEqual({
      ready: false,
      enabled: false,
      available: false,
      publicOpen: false,
    });
  });

  it('settles hidden when settings fail to load', () => {
    expect(read({ authedSettingsLoaded: false, error: new Error('down'), value: false })).toEqual({
      ready: true,
      enabled: false,
      available: false,
      publicOpen: false,
    });
  });
});
