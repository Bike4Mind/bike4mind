import { describe, expect, it, vi } from 'vitest';
import { renderHook } from '@testing-library/react';
import { useExploreEnabled } from './useExploreEnabled';

const settings = vi.hoisted(() => ({
  isLoading: false,
  authedSettingsLoaded: true,
  error: null as unknown,
  value: true,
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
  Object.assign(settings, { isLoading: false, authedSettingsLoaded: true, error: null, value: true }, next);
  return renderHook(() => useExploreEnabled()).result.current;
};

describe('useExploreEnabled', () => {
  it('follows the EnableExplore setting once settings have loaded', () => {
    expect(read({ value: true })).toEqual({ ready: true, enabled: true });
    expect(read({ value: false })).toEqual({ ready: true, enabled: false });
  });

  it('stays hidden, and not ready, while settings are still loading', () => {
    expect(read({ isLoading: true })).toEqual({ ready: false, enabled: false });
    expect(read({ authedSettingsLoaded: false })).toEqual({ ready: false, enabled: false });
  });

  it('settles hidden when settings fail to load', () => {
    expect(read({ authedSettingsLoaded: false, error: new Error('down'), value: false })).toEqual({
      ready: true,
      enabled: false,
    });
  });
});
