import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderHook } from '@testing-library/react';

const h = vi.hoisted(() => ({
  navigate: vi.fn(),
  pathname: '/gears',
  href: '/gears',
  setOpen: vi.fn(),
  post: vi.fn(),
  get: vi.fn(),
  toastInfo: vi.fn(),
  toastError: vi.fn(),
  openInNewTab: vi.fn(),
  setLakeMode: vi.fn(),
  openModal: vi.fn(),
  isFeatureEnabled: vi.fn(),
  settings: { experimentalFeatures: { enableResearchMode: true } } as {
    experimentalFeatures?: { enableResearchMode?: boolean };
  },
}));

vi.mock('@tanstack/react-router', () => ({
  useNavigate: () => h.navigate,
  useRouter: () => ({
    state: {
      get location() {
        return { href: h.href };
      },
    },
  }),
  useRouterState: ({ select }: { select: (s: { location: { pathname: string } }) => string }) =>
    select({ location: { pathname: h.pathname } }),
}));
vi.mock('@client/app/components/Files/Browser', () => ({ useFileBrowser: () => ({ setOpen: h.setOpen }) }));
vi.mock('@client/app/contexts/ApiContext', () => ({ api: { post: h.post, get: h.get } }));
vi.mock('sonner', () => ({ toast: { info: h.toastInfo, error: h.toastError } }));
vi.mock('@client/app/utils/externalLinks', () => ({ openInNewTab: h.openInNewTab }));
vi.mock('@client/app/hooks/useAdminSettingsCache', () => ({
  useAdminSettingsCache: () => ({ isFeatureEnabled: h.isFeatureEnabled }),
}));
vi.mock('@client/app/contexts/UserSettingsContext', () => ({ useUserSettings: () => ({ settings: h.settings }) }));
vi.mock('@client/app/components/Session/AISettings/useAdvancedAISettingsStore', () => ({
  useAdvancedAISettings: { getState: () => ({ openModal: h.openModal }) },
}));
vi.mock('@client/app/hooks/useDataLakeMode', () => ({
  default: { getState: () => ({ setEnabled: h.setLakeMode }) },
}));

import { useGearCta } from './useGearCta';

beforeEach(() => {
  vi.clearAllMocks();
  h.post.mockResolvedValue({});
  h.isFeatureEnabled.mockReturnValue(true);
  h.settings = { experimentalFeatures: { enableResearchMode: true } };
  h.pathname = '/gears';
  h.href = '/gears';
});

describe('useGearCta', () => {
  it('reports the gear as started, once per press, whatever the action', () => {
    const { result } = renderHook(() => useGearCta());
    result.current({ key: 'voice', ctaAction: 'navigate:/new' });
    expect(h.post.mock.calls).toEqual([['/api/gears/start', { key: 'voice' }]]);
    result.current({ key: 'clidocs', ctaAction: 'external:https://docs.example.com#stamp:clidocs' });
    expect(h.post.mock.calls.filter(([url]) => url === '/api/gears/start')).toEqual([
      ['/api/gears/start', { key: 'voice' }],
      ['/api/gears/start', { key: 'clidocs' }],
    ]);
  });

  it('still runs the action when the start report fails', () => {
    // A spy marks its own rejections handled, so the handler is checked on the promise itself.
    const report = Promise.reject(new Error('offline'));
    const handled = vi.spyOn(report, 'catch');
    h.post.mockReturnValue(report);
    const { result } = renderHook(() => useGearCta());
    expect(() => result.current({ key: 'files', ctaAction: 'files' })).not.toThrow();
    expect(h.setOpen).toHaveBeenCalledWith(true);
    expect(handled).toHaveBeenCalledTimes(1);
  });

  it('navigates with the query string split into search params', () => {
    const { result } = renderHook(() => useGearCta());
    result.current({ key: 'projects', ctaAction: 'navigate:/artifacts?status=live' });
    expect(h.navigate).toHaveBeenCalledWith({ to: '/artifacts', search: { status: 'live' } });
  });

  it('opens the file browser for files', () => {
    const { result } = renderHook(() => useGearCta());
    result.current({ key: 'projects', ctaAction: 'files' });
    expect(h.setOpen).toHaveBeenCalledWith(true);
  });

  it('opens external links and posts the stamp, then calls onStamped', async () => {
    const onStamped = vi.fn();
    const { result } = renderHook(() => useGearCta(onStamped));
    result.current({ key: 'projects', ctaAction: 'external:https://docs.example.com#stamp:clidocs' });
    expect(h.openInNewTab).toHaveBeenCalledWith('https://docs.example.com');
    expect(h.post).toHaveBeenCalledWith('/api/gears/stamp', { key: 'clidocs' });
    await vi.waitFor(() => expect(onStamped).toHaveBeenCalled());
  });

  it('swallows a failed stamp', async () => {
    h.post.mockRejectedValue(new Error('nope'));
    const onStamped = vi.fn();
    const { result } = renderHook(() => useGearCta(onStamped));
    expect(() => result.current({ key: 'projects', ctaAction: 'files#stamp:clidocs' })).not.toThrow();
    await new Promise(r => setTimeout(r, 0));
    expect(onStamped).not.toHaveBeenCalled();
  });

  describe('latestnotebook', () => {
    it('opens the most recently updated notebook', async () => {
      h.get.mockResolvedValue({ data: { data: [{ id: 'nb-1' }] } });
      const { result } = renderHook(() => useGearCta());
      result.current({ key: 'projects', ctaAction: 'latestnotebook' });
      await vi.waitFor(() => expect(h.navigate).toHaveBeenCalledWith({ to: '/notebooks/$id', params: { id: 'nb-1' } }));
      expect(h.get).toHaveBeenCalledWith('/api/sessions', { params: { pagination: { page: 1, limit: 1 } } });
      expect(h.toastInfo).not.toHaveBeenCalled();
    });

    it('lands on /new with a hint when the user has no notebooks', async () => {
      h.get.mockResolvedValue({ data: { data: [] } });
      const { result } = renderHook(() => useGearCta());
      result.current({ key: 'projects', ctaAction: 'latestnotebook' });
      await vi.waitFor(() => expect(h.navigate).toHaveBeenCalledWith({ to: '/new' }));
      expect(h.toastInfo).toHaveBeenCalled();
    });

    it('reports a failed lookup instead of claiming there are no notebooks', async () => {
      h.get.mockRejectedValue(new Error('nope'));
      const { result } = renderHook(() => useGearCta());
      result.current({ key: 'projects', ctaAction: 'latestnotebook' });
      await vi.waitFor(() => expect(h.navigate).toHaveBeenCalledWith({ to: '/new' }));
      expect(h.toastError).toHaveBeenCalled();
      expect(h.toastInfo).not.toHaveBeenCalled();
    });

    it('claims a stamp when one is attached', async () => {
      h.get.mockResolvedValue({ data: { data: [] } });
      const { result } = renderHook(() => useGearCta());
      result.current({ key: 'projects', ctaAction: 'latestnotebook#stamp:x' });
      expect(h.post).toHaveBeenCalledWith('/api/gears/stamp', { key: 'x' });
    });

    it('does not navigate when the user moved on before the lookup resolved', async () => {
      let resolve!: (v: unknown) => void;
      h.get.mockReturnValue(new Promise(r => (resolve = r)));
      const { result } = renderHook(() => useGearCta());
      result.current({ key: 'projects', ctaAction: 'latestnotebook' });
      h.href = '/projects';
      resolve({ data: { data: [{ id: 'nb-1' }] } });
      await vi.waitFor(() => expect(h.get).toHaveBeenCalled());
      await Promise.resolve();
      await Promise.resolve();
      expect(h.navigate).not.toHaveBeenCalled();
      expect(h.toastInfo).not.toHaveBeenCalled();
    });
  });

  describe('open:<feature>', () => {
    it('turns Data Lake mode on and lands on /new', () => {
      const { result } = renderHook(() => useGearCta());
      result.current({ key: 'projects', ctaAction: 'open:datalakes' });
      expect(h.setLakeMode).toHaveBeenCalledWith(true);
      expect(h.navigate).toHaveBeenCalledWith({ to: '/new' });
    });

    it('only navigates when Data Lakes is disabled', () => {
      h.isFeatureEnabled.mockReturnValue(false);
      const { result } = renderHook(() => useGearCta());
      result.current({ key: 'projects', ctaAction: 'open:datalakes' });
      expect(h.setLakeMode).not.toHaveBeenCalled();
      expect(h.navigate).toHaveBeenCalledWith({ to: '/new' });
    });

    it('opens the research tab when research mode is enabled', () => {
      const { result } = renderHook(() => useGearCta());
      result.current({ key: 'projects', ctaAction: 'open:research' });
      expect(h.openModal).toHaveBeenCalledWith('research-mode');
      expect(h.navigate).toHaveBeenCalledWith({ to: '/new' });
    });

    it('only navigates when research mode is not enabled', () => {
      h.settings = {};
      const { result } = renderHook(() => useGearCta());
      result.current({ key: 'projects', ctaAction: 'open:research' });
      expect(h.openModal).not.toHaveBeenCalled();
      expect(h.navigate).toHaveBeenCalledWith({ to: '/new' });
    });

    it('opens the model picker', () => {
      const { result } = renderHook(() => useGearCta());
      result.current({ key: 'projects', ctaAction: 'open:models' });
      expect(h.openModal).toHaveBeenCalledWith('ai-settings');
      expect(h.navigate).toHaveBeenCalledWith({ to: '/new' });
    });

    it('opens the model picker in place on a session page', () => {
      h.pathname = '/notebooks/abc';
      const { result } = renderHook(() => useGearCta());
      result.current({ key: 'projects', ctaAction: 'open:models' });
      expect(h.openModal).toHaveBeenCalledWith('ai-settings');
      expect(h.navigate).not.toHaveBeenCalled();
    });

    it('only navigates for an unknown feature', () => {
      const { result } = renderHook(() => useGearCta());
      result.current({ key: 'projects', ctaAction: 'open:toString' });
      expect(h.openModal).not.toHaveBeenCalled();
      expect(h.setLakeMode).not.toHaveBeenCalled();
      expect(h.navigate).toHaveBeenCalledWith({ to: '/new' });
    });

    it('posts the stamp after opening', () => {
      const { result } = renderHook(() => useGearCta());
      result.current({ key: 'projects', ctaAction: 'open:models#stamp:models' });
      expect(h.post).toHaveBeenCalledWith('/api/gears/stamp', { key: 'models' });
    });
  });
});
