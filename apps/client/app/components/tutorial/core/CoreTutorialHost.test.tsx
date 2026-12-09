import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { TutorialProgressEntry, TutorialRunModule } from '@bike4mind/common';

const post = vi.hoisted(() => vi.fn());
const enabled = vi.hoisted(() => ({ current: false }));
const off = vi.hoisted(() => ({ current: false }));
const runData = vi.hoisted(() => ({
  modules: [] as TutorialRunModule[],
  progress: {} as Record<string, TutorialProgressEntry>,
  failed: false,
  session: 's1' as string | null,
  path: '/notebooks/s1',
}));
const launcher = vi.hoisted(() => ({ start: vi.fn(), resume: vi.fn() }));
const toast = vi.hoisted(() => Object.assign(vi.fn(), { info: vi.fn() }));
const questsFor = vi.hoisted(() => vi.fn());

vi.mock('@client/app/contexts/ApiContext', () => ({ api: { post, get: vi.fn(), put: vi.fn() } }));
vi.mock('@client/app/hooks/data/tutorials', () => ({
  useTutorialsEnabled: () => enabled.current,
  useCoreTutorialsOff: () => off.current,
}));
vi.mock('@client/app/contexts/SessionsContext', () => ({ useSessions: () => ({ currentSessionId: runData.session }) }));
vi.mock('@client/app/hooks/data/sessions', () => ({
  useGetSessionQuests: (sessionId: string | null) => {
    questsFor(sessionId);
    return { data: undefined };
  },
}));
vi.mock('@client/app/hooks/tutorials/useTutorialRun', () => ({
  useTutorialRunModules: () => ({
    data: runData.modules,
    isSuccess: !runData.failed,
    isError: runData.failed,
    isPending: false,
  }),
  useTutorialProgress: () => ({ data: runData.progress, isError: false, isPending: false }),
}));
vi.mock('@tanstack/react-router', () => ({
  useNavigate: () => vi.fn(),
  useLocation: ({ select }: { select: (location: { pathname: string }) => unknown }) =>
    select({ pathname: runData.path }),
}));
vi.mock('../agentMode', () => ({ useTutorialAutoRouteOff: () => undefined }));
// The toast options are the runner's own, so a placement change there reaches these assertions.
vi.mock('../TutorialRunner', async importOriginal => ({
  OFF_NOTICE: 'off',
  LANDED_EARLIER_NOTICE: 'landed earlier',
  LANDED_EARLIER_TOAST: (await importOriginal<typeof import('../TutorialRunner')>()).LANDED_EARLIER_TOAST,
  TutorialRunner: () => <div data-testid="runner-stub" />,
}));
vi.mock('sonner', () => ({ toast }));
vi.mock('./TutorialPicker', () => ({ TutorialPicker: () => null }));
vi.mock('./useCoreTutorialLauncher', () => ({ useCoreTutorialLauncher: () => launcher }));

import { PROJECTS_STEPS } from '@bike4mind/server-utils/tutorials/modules/projects/steps';
import { CORE_TUTORIALS_API_BASE } from '../hostBase';
import { resetTutorialStores, tutorialStoreFor } from '../useTutorialStore';
import { CoreTutorialHost } from './CoreTutorialHost';
import { readTabWalk, writeTabWalk } from './pickUp';
import { useTutorialPicker } from './tutorialPickerStore';

const firstSteps: TutorialRunModule = {
  id: 'first-steps',
  title: 'First steps',
  pitch: '',
  version: 1,
  revision: 0,
  track: 'basics',
  steps: [
    { id: 'a', type: 'point', title: 'A', body: '' },
    { id: 'b', type: 'bridge', title: 'B', body: '' },
  ],
} as unknown as TutorialRunModule;

const promptModule: TutorialRunModule = {
  ...firstSteps,
  id: 'prompt-module',
  steps: [
    { id: 'p', type: 'prompt', turn: 0, prompt: 'Hello?' },
    { id: 'a', type: 'point', title: 'A', body: '' },
  ],
} as unknown as TutorialRunModule;

const inProgressOnS1: TutorialProgressEntry = {
  status: 'in_progress',
  sessionId: 's1',
  stepId: 'b',
  moduleVersion: 1,
} as unknown as TutorialProgressEntry;

const renderHost = () =>
  render(
    <QueryClientProvider client={new QueryClient()}>
      <CoreTutorialHost />
    </QueryClientProvider>
  );

afterEach(() => {
  resetTutorialStores();
  runData.modules = [];
  runData.progress = {};
  runData.failed = false;
  runData.session = 's1';
  runData.path = '/notebooks/s1';
  sessionStorage.clear();
  vi.clearAllMocks();
  off.current = false;
  useTutorialPicker.setState({
    open: false,
    requestedTrack: null,
    walkOnScreen: false,
    walkPrompt: null,
    walkResuming: false,
  });
});

describe('CoreTutorialHost', () => {
  it('renders nothing and asks the server nothing while core tutorials are switched off', () => {
    enabled.current = false;
    const { container } = renderHost();
    expect(container).toBeEmptyDOMElement();
    expect(post).not.toHaveBeenCalled();
  });

  it('picks a saved walk up on its own notebook', () => {
    enabled.current = true;
    runData.modules = [firstSteps];
    runData.progress = { 'first-steps': inProgressOnS1 };
    renderHost();
    expect(screen.getByTestId('runner-stub')).toBeInTheDocument();
    expect(tutorialStoreFor(CORE_TUTORIALS_API_BASE).getState().active?.stepId).toBe('b');
  });

  it('picks up a walk still on its first step, which has no saved position yet', () => {
    enabled.current = true;
    runData.modules = [firstSteps];
    runData.progress = { 'first-steps': { ...inProgressOnS1, stepId: undefined } };
    renderHost();
    expect(tutorialStoreFor(CORE_TUTORIALS_API_BASE).getState().active?.stepId).toBe('a');
  });

  it('carries the quests the last resume settled into the walk it picks up', () => {
    enabled.current = true;
    runData.modules = [firstSteps];
    runData.progress = { 'first-steps': { ...inProgressOnS1, settledQuestIds: ['refused'] } };
    renderHost();
    expect(tutorialStoreFor(CORE_TUTORIALS_API_BASE).getState().active?.settledQuestIds).toEqual(['refused']);
  });

  it('does not restart a walk the user just left on the same notebook', () => {
    enabled.current = true;
    runData.modules = [firstSteps];
    runData.progress = { 'first-steps': inProgressOnS1 };
    const store = tutorialStoreFor(CORE_TUTORIALS_API_BASE);
    store.getState().begin({ moduleId: 'first-steps', sessionId: 's1', stepId: 'a', version: 1 });
    renderHost();
    expect(screen.getByTestId('runner-stub')).toBeInTheDocument();

    act(() => store.getState().end());

    expect(store.getState().active).toBeNull();
    expect(screen.queryByTestId('runner-stub')).not.toBeInTheDocument();
  });

  describe('a track an entry point asks for', () => {
    it('starts the first tutorial of a track that is not started', () => {
      enabled.current = true;
      runData.modules = [firstSteps];
      renderHost();
      act(() => useTutorialPicker.getState().requestTrack('basics'));
      expect(launcher.start).toHaveBeenCalledWith('first-steps');
      expect(useTutorialPicker.getState().requestedTrack).toBeNull();
    });

    it('resumes a tutorial of the track that is in progress', () => {
      enabled.current = true;
      runData.modules = [firstSteps];
      runData.progress = { 'first-steps': { ...inProgressOnS1, sessionId: 'other' } };
      renderHost();
      act(() => useTutorialPicker.getState().requestTrack('basics'));
      expect(launcher.resume).toHaveBeenCalledWith('first-steps');
      expect(launcher.start).not.toHaveBeenCalled();
    });

    it('opens the picker, and drops the request, when the lists cannot be read', () => {
      enabled.current = true;
      runData.failed = true;
      renderHost();
      act(() => useTutorialPicker.getState().requestTrack('basics'));
      expect(useTutorialPicker.getState().open).toBe(true);
      expect(useTutorialPicker.getState().requestedTrack).toBeNull();
      expect(launcher.start).not.toHaveBeenCalled();
    });
  });

  it('ends the walk with a notice when its tutorial is switched off', () => {
    enabled.current = true;
    runData.modules = [firstSteps];
    runData.progress = { 'first-steps': inProgressOnS1 };
    const { rerender } = renderHost();
    expect(tutorialStoreFor(CORE_TUTORIALS_API_BASE).getState().active).not.toBeNull();

    runData.modules = [];
    rerender(
      <QueryClientProvider client={new QueryClient()}>
        <CoreTutorialHost />
      </QueryClientProvider>
    );

    expect(tutorialStoreFor(CORE_TUTORIALS_API_BASE).getState().active).toBeNull();
    expect(toast.info).toHaveBeenCalledWith('off', { position: 'bottom-left' });
  });

  it("picks up this notebook's saved walk once a walk on another notebook ends", () => {
    enabled.current = true;
    runData.modules = [firstSteps];
    runData.progress = { 'first-steps': { ...inProgressOnS1, sessionId: 's2' } };
    runData.session = 's2';
    const store = tutorialStoreFor(CORE_TUTORIALS_API_BASE);
    store.getState().begin({ moduleId: 'first-steps', sessionId: 's9', stepId: 'a', version: 1 });
    renderHost();
    expect(store.getState().active?.sessionId).toBe('s9');

    act(() => store.getState().end());

    expect(store.getState().active?.sessionId).toBe('s2');
  });

  describe('the recorded prompt it publishes', () => {
    const walkAt = (stepId: string) => {
      enabled.current = true;
      runData.modules = [promptModule];
      runData.progress = {
        'prompt-module': { ...inProgressOnS1, stepId },
      };
      renderHost();
    };

    it('publishes the prompt of a prompt step', () => {
      walkAt('p');
      expect(useTutorialPicker.getState().walkOnScreen).toBe(true);
      expect(useTutorialPicker.getState().walkPrompt).toBe('Hello?');
    });

    it('publishes none on any other step', () => {
      walkAt('a');
      expect(useTutorialPicker.getState().walkOnScreen).toBe(true);
      expect(useTutorialPicker.getState().walkPrompt).toBeNull();
    });
  });
  describe('a reload on a page outside any notebook', () => {
    const projects: TutorialRunModule = {
      ...firstSteps,
      id: 'projects',
      track: 'work',
      steps: PROJECTS_STEPS,
    } as unknown as TutorialRunModule;

    /** The tab showed the walk on s1 before the reload; now no notebook is open and the page is `path`. */
    const reloadAt = (stepId: string, path: string, { tabShowedIt = true, status = 'in_progress' } = {}) => {
      enabled.current = true;
      runData.modules = [projects];
      runData.progress = { projects: { ...inProgressOnS1, stepId, status } as TutorialProgressEntry };
      runData.session = null;
      runData.path = path;
      if (tabShowedIt) writeTabWalk({ moduleId: 'projects', sessionId: 's1' });
      return renderHost();
    };

    // Every step of the Projects tour. A dialog step (no anchor) comes back at the step that opens its dialog.
    it.each([
      ['projects-open', '/projects', 'projects-open'],
      ['projects-create', '/projects', 'projects-create'],
      ['projects-name', '/projects', 'projects-create'],
      ['projects-files-tab', '/projects/p1', 'projects-files-tab'],
      ['projects-pick-file', '/projects/p1', 'projects-files-tab'],
      ['projects-notebooks-tab', '/projects/p1', 'projects-notebooks-tab'],
      ['projects-pick-notebook', '/projects/p1', 'projects-notebooks-tab'],
      ['projects-open-notebook', '/projects/p1', 'projects-open-notebook'],
      ['projects-ask', '/projects/p1', 'projects-ask'],
      ['projects-done', '/projects/p1', 'projects-done'],
    ])('picks the walk up on %s at %s, with the card on %s', (saved, path, shown) => {
      reloadAt(saved, path);
      expect(screen.getByTestId('runner-stub')).toBeInTheDocument();
      expect(tutorialStoreFor(CORE_TUTORIALS_API_BASE).getState().active).toMatchObject({
        moduleId: 'projects',
        sessionId: 's1',
        stepId: shown,
      });
      expect(useTutorialPicker.getState().walkOnScreen).toBe(true);
      if (shown === saved) expect(toast.info).not.toHaveBeenCalled();
      else expect(toast.info).toHaveBeenCalledWith('landed earlier', { position: 'top-center' });
    });

    // On a phone the card docks along the bottom edge, so a notice at the Toaster's bottom default covers its buttons.
    it('raises the step-back notice at the top, off the buttons of a card docked along the bottom', () => {
      reloadAt('projects-name', '/projects');
      expect(tutorialStoreFor(CORE_TUTORIALS_API_BASE).getState().active?.stepId).toBe('projects-create');
      const [, options] = toast.info.mock.calls.find(([message]) => message === 'landed earlier') ?? [];
      expect(options?.position).toMatch(/^top-/);
    });

    it('does not pick a walk up in a fresh tab, which showed none', () => {
      reloadAt('projects-files-tab', '/projects/p1', { tabShowedIt: false });
      expect(tutorialStoreFor(CORE_TUTORIALS_API_BASE).getState().active).toBeNull();
      expect(screen.queryByTestId('runner-stub')).not.toBeInTheDocument();
    });

    it('leaves a walk the user left', () => {
      reloadAt('projects-files-tab', '/projects/p1', { status: 'left' });
      expect(tutorialStoreFor(CORE_TUTORIALS_API_BASE).getState().active).toBeNull();
      expect(readTabWalk()).toBeNull();
    });

    it('waits for a notebook route to open its session, and picks up that notebook walk alone', () => {
      enabled.current = true;
      runData.modules = [projects];
      runData.progress = { projects: { ...inProgressOnS1, stepId: 'projects-ask' } };
      runData.session = null;
      runData.path = '/notebooks/s1';
      writeTabWalk({ moduleId: 'projects', sessionId: 's1' });
      const { rerender } = renderHost();
      expect(tutorialStoreFor(CORE_TUTORIALS_API_BASE).getState().active).toBeNull();
      expect(screen.queryByTestId('runner-stub')).not.toBeInTheDocument();

      runData.session = 's1';
      rerender(
        <QueryClientProvider client={new QueryClient()}>
          <CoreTutorialHost />
        </QueryClientProvider>
      );
      expect(tutorialStoreFor(CORE_TUTORIALS_API_BASE).getState().active?.stepId).toBe('projects-ask');
      expect(screen.getByTestId('runner-stub')).toBeInTheDocument();
    });

    it('does not pick up another module that shares the tab walk session', () => {
      enabled.current = true;
      runData.modules = [projects];
      runData.progress = { projects: { ...inProgressOnS1, stepId: 'projects-files-tab' } };
      runData.session = null;
      runData.path = '/projects/p1';
      writeTabWalk({ moduleId: 'first-steps', sessionId: 's1' });
      renderHost();
      expect(tutorialStoreFor(CORE_TUTORIALS_API_BASE).getState().active).toBeNull();
      expect(readTabWalk()).toBeNull();
    });

    it('keeps the tab walk when a reload on another notebook finds nothing to pick up', () => {
      enabled.current = true;
      runData.modules = [projects];
      runData.progress = { projects: { ...inProgressOnS1, stepId: 'projects-files-tab' } };
      runData.session = 's2';
      runData.path = '/notebooks/s2';
      writeTabWalk({ moduleId: 'projects', sessionId: 's1' });
      renderHost();
      expect(tutorialStoreFor(CORE_TUTORIALS_API_BASE).getState().active).toBeNull();
      expect(readTabWalk()).toEqual({ moduleId: 'projects', sessionId: 's1' });
    });

    it('keeps the tab walk while the lists are not in yet, so a second reload still finds it', () => {
      runData.failed = true;
      reloadAt('projects-files-tab', '/projects/p1');
      expect(tutorialStoreFor(CORE_TUTORIALS_API_BASE).getState().active).toBeNull();
      expect(readTabWalk()).toEqual({ moduleId: 'projects', sessionId: 's1' });
    });

    it('does not pick the walk up again once the user leaves it', () => {
      const { rerender } = reloadAt('projects-files-tab', '/projects/p1');
      act(() => tutorialStoreFor(CORE_TUTORIALS_API_BASE).getState().end());
      runData.path = '/projects';
      rerender(
        <QueryClientProvider client={new QueryClient()}>
          <CoreTutorialHost />
        </QueryClientProvider>
      );
      expect(tutorialStoreFor(CORE_TUTORIALS_API_BASE).getState().active).toBeNull();
      expect(readTabWalk()).toBeNull();
    });
  });

  describe('which page shows the running walk', () => {
    const walkOnS1At = (session: string | null, path: string) => {
      enabled.current = true;
      runData.modules = [firstSteps];
      runData.session = session;
      runData.path = path;
      tutorialStoreFor(CORE_TUTORIALS_API_BASE)
        .getState()
        .begin({ moduleId: 'first-steps', sessionId: 's1', stepId: 'a', version: 1 });
      renderHost();
    };

    it('shows it outside any notebook when none is open', () => {
      walkOnS1At(null, '/projects');
      expect(screen.getByTestId('runner-stub')).toBeInTheDocument();
      // The walk's own quests, so a message of the user's own still ends it there.
      expect(questsFor).toHaveBeenLastCalledWith('s1');
    });

    it('hides it on the new-notebook page', () => {
      walkOnS1At(null, '/new');
      expect(screen.queryByTestId('runner-stub')).not.toBeInTheDocument();
    });

    it('hides it outside a notebook while another notebook is the open one', () => {
      walkOnS1At('s2', '/projects');
      expect(screen.queryByTestId('runner-stub')).not.toBeInTheDocument();
    });

    it('remembers the walk for this tab while it runs, and forgets it once it ends', () => {
      walkOnS1At('s1', '/notebooks/s1');
      expect(readTabWalk()).toEqual({ moduleId: 'first-steps', sessionId: 's1' });
      act(() => tutorialStoreFor(CORE_TUTORIALS_API_BASE).getState().end());
      expect(readTabWalk()).toBeNull();
    });
  });
});

describe('the hold on first-run surfaces while a reloaded walk is awaited', () => {
  const resuming = () => useTutorialPicker.getState().walkResuming;
  const holdFor = (path: string) => {
    useTutorialPicker.setState({ walkResuming: true });
    enabled.current = true;
    runData.session = null;
    runData.path = path;
  };

  it('ends once core tutorials are known to be off', () => {
    useTutorialPicker.setState({ walkResuming: true });
    enabled.current = false;
    off.current = true;
    renderHost();
    expect(resuming()).toBe(false);
  });

  it('stays while the settings that say whether tutorials are on still load', () => {
    useTutorialPicker.setState({ walkResuming: true });
    enabled.current = false;
    off.current = false;
    renderHost();
    expect(resuming()).toBe(true);
  });

  it('ends when there is nothing to pick up off a notebook', () => {
    holdFor('/projects');
    writeTabWalk({ moduleId: 'projects', sessionId: 's1' });
    renderHost();
    expect(resuming()).toBe(false);
  });

  it('ends when the tutorial lists fail to load', () => {
    holdFor('/projects');
    runData.failed = true;
    renderHost();
    expect(resuming()).toBe(false);
  });

  it('ends once the walk is picked up and shown', () => {
    useTutorialPicker.setState({ walkResuming: true });
    enabled.current = true;
    runData.modules = [firstSteps];
    runData.progress = { 'first-steps': inProgressOnS1 };
    renderHost();
    expect(useTutorialPicker.getState().walkOnScreen).toBe(true);
    expect(resuming()).toBe(false);
  });

  it('ends when the host unmounts', () => {
    holdFor('/projects');
    runData.failed = false;
    runData.modules = [firstSteps];
    writeTabWalk({ moduleId: 'first-steps', sessionId: 's1' });
    runData.progress = {};
    const { unmount } = renderHost();
    useTutorialPicker.setState({ walkResuming: true });
    unmount();
    expect(resuming()).toBe(false);
  });
});
