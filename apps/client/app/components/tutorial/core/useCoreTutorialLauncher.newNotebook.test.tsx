import { afterEach, describe, expect, it, vi } from 'vitest';
import { useSyncExternalStore, type ReactNode } from 'react';
import { act, renderHook, type RenderHookResult } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { TutorialProgressEntry, TutorialRunModule } from '@bike4mind/common';

// Resume from a notebook made in this page load: the launcher and the notebook route's session sync
// (useOpenRoutedSession, mounted by SessionContainer) share one sessions context, as they do in the app.

const transport = vi.hoisted(() => ({ start: vi.fn(), resume: vi.fn(), progress: vi.fn() }));
const router = vi.hoisted(() => ({ state: { location: { pathname: '/notebooks/fresh', search: {} } } }));
const notebook = vi.hoisted(() => ({ view: null as { unmount: () => void } | null }));
// Leaving the notebook unmounts its chat; a tick first, so the context change renders before the route does.
const navigate = vi.hoisted(() =>
  vi.fn(async (destination: { to: string }) => {
    await new Promise(resolve => setTimeout(resolve, 0));
    router.state.location.pathname = destination.to;
    notebook.view?.unmount();
    notebook.view = null;
  })
);

// Like the real changeSession: an optimistic id is skipped, any other moves the context after a tick.
const sessions = vi.hoisted(() => {
  let current: string | null = null;
  const listeners = new Set<() => void>();
  const set = (id: string | null) => {
    current = id;
    listeners.forEach(listener => listener());
  };
  return {
    get: () => current,
    set,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    changeSession: vi.fn(async (id: string) => {
      if (id.startsWith('tmp-')) return;
      await Promise.resolve();
      set(id);
    }),
    setCurrentSessionId: vi.fn((id: string | null) => set(id)),
    setCurrentSession: vi.fn(),
  };
});

vi.mock('../hostBase', async importOriginal => ({
  ...(await importOriginal<typeof import('../hostBase')>()),
  useTutorialHost: () => ({ apiBase: '/api/tutorials', transport }),
  useTutorialHostBase: () => '/api/tutorials',
}));
vi.mock('@tanstack/react-router', () => ({ useNavigate: () => navigate, useRouter: () => router }));
vi.mock('@client/app/contexts/SessionsContext', () => ({
  useSessions: () => ({
    currentSessionId: useSyncExternalStore(sessions.subscribe, sessions.get),
    changeSession: sessions.changeSession,
    setCurrentSessionId: sessions.setCurrentSessionId,
    setCurrentSession: sessions.setCurrentSession,
  }),
}));
vi.mock('@client/app/utils/sessionActivityCleanup', () => ({ recordSessionActivity: vi.fn() }));
vi.mock('../TutorialRunner', () => ({ LANDED_EARLIER_NOTICE: 'Picks up at the step that sets the page up.' }));
vi.mock('sonner', () => ({ toast: vi.fn() }));
vi.mock('@client/app/hooks/useChatInput', () => ({
  useChatInput: { getState: () => ({ setDraft: vi.fn(), setChatInputValue: vi.fn(), requestFocus: vi.fn() }) },
}));

import { useOpenRoutedSession } from '@client/app/components/Session/hooks/useOpenRoutedSession';
import { CORE_TUTORIALS_API_BASE } from '../hostBase';
import { resetTutorialStores, tutorialStoreFor } from '../useTutorialStore';
import { useCoreTutorialLauncher } from './useCoreTutorialLauncher';

// Shaped like the core Projects walk, which leaves its notebook for Projects at its second step.
const projects = {
  id: 'projects',
  title: 'Work in a project',
  pitch: '',
  version: 1,
  revision: 0,
  steps: [
    { id: 'projects-open', type: 'point', anchor: 'sidenav-nav-projects', body: '' },
    { id: 'projects-create', type: 'point', anchor: 'new-project-btn', body: '' },
  ],
} as unknown as TutorialRunModule;

type Route = { id: string | undefined };

/** New Chat and a first send: the send path sets the context itself (tmp id, then the real one) as the URL follows. */
const sendFromNewChat = async () => {
  const view: RenderHookResult<void, Route> = renderHook(({ id }: Route) => useOpenRoutedSession(id, false), {
    initialProps: { id: undefined },
  });
  notebook.view = view;
  act(() => sessions.setCurrentSessionId('tmp-1'));
  view.rerender({ id: 'tmp-1' });
  act(() => sessions.setCurrentSessionId('fresh'));
  view.rerender({ id: 'fresh' });
  await act(async () => await Promise.resolve());
};

const renderLauncher = () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  return renderHook(() => useCoreTutorialLauncher([projects]), { wrapper }).result;
};

const resumeProjects = async () => {
  const launcher = renderLauncher();
  await act(async () => {
    await launcher.current.resume('projects');
    await new Promise(resolve => setTimeout(resolve, 0));
  });
};

afterEach(() => {
  vi.clearAllMocks();
  notebook.view?.unmount();
  notebook.view = null;
  sessions.set(null);
  router.state.location.pathname = '/notebooks/fresh';
  resetTutorialStores();
});

describe('resuming an off-notebook step from a notebook made in this page load', () => {
  it("ends on the step's page with the walk's notebook current, for a walk running in this tab", async () => {
    tutorialStoreFor(CORE_TUTORIALS_API_BASE)
      .getState()
      .begin({ moduleId: 'projects', sessionId: 'walk', stepId: 'projects-create', version: 1, revision: 0 });
    await sendFromNewChat();
    await resumeProjects();
    expect(navigate).toHaveBeenCalledWith({ to: '/projects' });
    expect(sessions.changeSession).not.toHaveBeenCalledWith('fresh');
    expect(sessions.get()).toBe('walk');
  });

  it("ends on the step's page with the walk's notebook current, for a walk the server resumes", async () => {
    transport.progress.mockResolvedValue({
      projects: {
        status: 'in_progress',
        sessionId: 'walk',
        stepId: 'projects-create',
        moduleVersion: 1,
        moduleRevision: 0,
      } as unknown as TutorialProgressEntry,
    });
    transport.resume.mockResolvedValue({ sessionId: 'walk', version: 1, revision: 0 });
    await sendFromNewChat();
    await resumeProjects();
    expect(navigate).toHaveBeenCalledWith({ to: '/projects' });
    expect(sessions.changeSession).not.toHaveBeenCalledWith('fresh');
    expect(sessions.get()).toBe('walk');
  });
});
