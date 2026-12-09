import { renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// statusData caches its data source per module, so each case loads a fresh copy under its own env.
const loadHook = async () => (await import('./statusData')).useStatusPageHref;

describe('useStatusPageHref', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.stubGlobal(
      'fetch',
      vi.fn(() => new Promise(() => {}))
    );
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it('links to the status site when one is configured', async () => {
    vi.stubEnv('NEXT_PUBLIC_STATUS_PAGE_URL', 'https://status.example.com');
    const useStatusPageHref = await loadHook();
    expect(renderHook(() => useStatusPageHref()).result.current).toBe('https://status.example.com');
  });

  it('shows no link without a status site while the in-app page is not known to serve', async () => {
    vi.stubEnv('NEXT_PUBLIC_STATUS_PAGE_URL', '');
    const useStatusPageHref = await loadHook();
    expect(renderHook(() => useStatusPageHref()).result.current).toBeNull();
  });

  it.each(['https://status.example.com/page', 'http://status.example.com', `https://${window.location.host}`])(
    'ignores a status site URL that is not a usable bare https origin: %s',
    async raw => {
      vi.stubEnv('NEXT_PUBLIC_STATUS_PAGE_URL', raw);
      const useStatusPageHref = await loadHook();
      expect(renderHook(() => useStatusPageHref()).result.current).toBeNull();
    }
  );
});
