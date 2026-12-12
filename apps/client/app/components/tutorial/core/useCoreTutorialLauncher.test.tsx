import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReactNode } from 'react';
import { act, renderHook } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { TutorialProgressEntry, TutorialRunModule } from '@bike4mind/common';

const transport = vi.hoisted(() => ({
  start: vi.fn(),
  resume: vi.fn(),
  progress: vi.fn(),
}));
const navigate = vi.hoisted(() => vi.fn(async () => undefined));
const toast = vi.hoisted(() => Object.assign(vi.fn(), { info: vi.fn() }));
const router = vi.hoisted(() => ({
  state: { location: { pathname: '/notebooks/elsewhere', search: {} as { tab?: string } } },
}));
const changeSession = vi.hoisted(() => vi.fn(async (_sessionId: string) => undefined));

vi.mock('../hostBase', async importOriginal => ({
  ...(await importOriginal<typeof import('../hostBase')>()),
  useTutorialHost: () => ({ apiBase: '/api/tutorials', transport }),
  useTutorialHostBase: () => '/api/tutorials',
}));
vi.mock('@tanstack/react-router', () => ({ useNavigate: () => navigate, useRouter: () => router }));
vi.mock('@client/app/contexts/SessionsContext', () => ({ useSessions: () => ({ changeSession }) }));
// The runner's import chain is heavy and the launcher needs only its notice.
vi.mock('../TutorialRunner', () => ({ LANDED_EARLIER_NOTICE: 'Picks up at the step that sets the page up.' }));
vi.mock('sonner', () => ({ toast }));
vi.mock('@client/app/hooks/useChatInput', () => ({
  useChatInput: { getState: () => ({ setDraft: vi.fn(), setChatInputValue: vi.fn(), requestFocus: vi.fn() }) },
}));

import { CORE_TUTORIALS_API_BASE } from '../hostBase';
import { LANDED_EARLIER_NOTICE } from '../TutorialRunner';
import { tutorialProgressKey } from '../tutorialKeys';
import { resetTutorialStores, tutorialStoreFor } from '../useTutorialStore';
import { useTutorialPicker } from './tutorialPickerStore';
import {
  RESUME_FAILED_NOTICE,
  RESUME_FELL_BACK_NOTICE,
  START_FAILED_NOTICE,
  openingPromptOf,
  useCoreTutorialLauncher,
} from './useCoreTutorialLauncher';

const firstSteps = {
  id: 'first-steps',
  title: 'First steps',
  pitch: '',
  version: 1,
  revision: 0,
  steps: [
    { id: 'send', type: 'prompt', turn: 0, prompt: 'Hello?', title: 'Send', body: '' },
    { id: 'done', type: 'bridge', title: 'Done', body: '' },
  ],
} as unknown as TutorialRunModule;

const savedWalk = {
  status: 'in_progress',
  sessionId: 'old',
  stepId: 'done',
  moduleVersion: 1,
  moduleRevision: 0,
} as unknown as TutorialProgressEntry;

const started = { sessionId: 'new', version: 1, revision: 0 };
const httpError = (status: number) => Object.assign(new Error(`HTTP ${status}`), { response: { status } });

// Shaped like the core Projects walk: it crosses from its notebook to Projects and a project's page, and back.
const projects = {
  id: 'projects',
  title: 'Work in a project',
  pitch: '',
  version: 1,
  revision: 0,
  steps: [
    { id: 'projects-open', type: 'point', anchor: 'sidenav-nav-projects', body: '' },
    { id: 'projects-create', type: 'point', anchor: 'new-project-btn', body: '' },
    { id: 'projects-name', type: 'point', body: '' },
    { id: 'projects-files-tab', type: 'point', anchor: 'project-tab-files', body: '' },
    { id: 'projects-ask', type: 'prompt', turn: 0, prompt: 'Due?', anchor: 'session-bottom-container', body: '' },
    { id: 'projects-renamed', type: 'point', anchor: 'some-new-anchor', body: '' },
    { id: 'projects-done', type: 'bridge', body: '' },
  ],
} as unknown as TutorialRunModule;

// Shaped like the core Import history walk: its import button renders only on the profile Settings tab.
const importHistory = {
  id: 'import-history',
  title: 'Import your history',
  pitch: '',
  version: 1,
  revision: 0,
  steps: [
    { id: 'import-history-open-settings', type: 'point', anchor: 'settings-tab', body: '' },
    { id: 'import-history-open-importer', type: 'point', anchor: 'settings-import-history-btn', body: '' },
    { id: 'import-history-upload', type: 'point', body: '' },
  ],
} as unknown as TutorialRunModule;

const savedAt = (stepId: string) =>
  ({ ...savedWalk, sessionId: 'walk', stepId }) as unknown as TutorialProgressEntry;

const renderLauncherWithClient = (modules: readonly TutorialRunModule[] = [firstSteps]) => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  return { client, launcher: renderHook(() => useCoreTutorialLauncher(modules), { wrapper }).result };
};

const renderLauncher = () => renderLauncherWithClient().launcher;

beforeEach(() => {
  transport.start.mockResolvedValue(started);
  transport.progress.mockResolvedValue({ 'first-steps': savedWalk });
});

afterEach(() => {
  vi.clearAllMocks();
  navigate.mockReset();
  navigate.mockResolvedValue(undefined);
  router.state.location.pathname = '/notebooks/elsewhere';
  router.state.location.search = {};
  resetTutorialStores();
  useTutorialPicker.setState({ open: false, launching: false });
});

describe('useCoreTutorialLauncher', () => {
  it('opens one tutorial notebook when start is pressed twice in a row', async () => {
    const launcher = renderLauncher();
    await act(async () => {
      await Promise.all([launcher.current.start('first-steps'), launcher.current.start('first-steps')]);
    });
    expect(transport.start).toHaveBeenCalledTimes(1);
    expect(navigate).toHaveBeenCalledWith({ to: '/notebooks/$id', params: { id: 'new' } });
  });

  it("refreshes the File Browser after a start, which issues or lifts the module's sample file", async () => {
    const { client, launcher } = renderLauncherWithClient();
    const invalidate = vi.spyOn(client, 'invalidateQueries');
    await act(async () => {
      await launcher.current.start('first-steps');
    });
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ['fabFiles'] });
  });

  it('leaves the File Browser alone when the start fails', async () => {
    transport.start.mockRejectedValue(new Error('Network Error'));
    const { client, launcher } = renderLauncherWithClient();
    const invalidate = vi.spyOn(client, 'invalidateQueries');
    await act(async () => {
      await launcher.current.start('first-steps');
    });
    expect(invalidate).not.toHaveBeenCalledWith({ queryKey: ['fabFiles'] });
  });

  it('marks a walk as launching from the click until the notebook opens', async () => {
    let launchingDuringStart: boolean | undefined;
    transport.start.mockImplementation(async () => {
      launchingDuringStart = useTutorialPicker.getState().launching;
      return started;
    });
    const launcher = renderLauncher();
    await act(() => launcher.current.start('first-steps'));
    expect(launchingDuringStart).toBe(true);
    expect(useTutorialPicker.getState().launching).toBe(false);
  });

  it('clears launching when the start fails', async () => {
    transport.start.mockRejectedValue(new Error('Network Error'));
    const launcher = renderLauncher();
    await act(() => launcher.current.start('first-steps'));
    expect(useTutorialPicker.getState().launching).toBe(false);
  });

  it('tells the user when the tutorial cannot be started, and goes nowhere', async () => {
    transport.start.mockRejectedValue(new Error('Network Error'));
    const launcher = renderLauncher();
    await act(() => launcher.current.start('first-steps'));
    expect(toast.info).toHaveBeenCalledWith(START_FAILED_NOTICE, { position: 'bottom-left' });
    expect(navigate).not.toHaveBeenCalled();
    expect(tutorialStoreFor(CORE_TUTORIALS_API_BASE).getState().active).toBeNull();
  });

  it('starts over with a notice when the server refuses the resume', async () => {
    transport.resume.mockRejectedValue(httpError(409));
    const launcher = renderLauncher();
    await act(() => launcher.current.resume('first-steps'));
    expect(toast.info).toHaveBeenCalledWith(RESUME_FELL_BACK_NOTICE, { position: 'bottom-left' });
    expect(transport.start).toHaveBeenCalledTimes(1);
  });

  it('keeps the saved walk when the resume fails for another reason', async () => {
    transport.resume.mockRejectedValue(new Error('Network Error'));
    const launcher = renderLauncher();
    await act(() => launcher.current.resume('first-steps'));
    expect(toast.info).toHaveBeenCalledWith(RESUME_FAILED_NOTICE, { position: 'bottom-left' });
    expect(transport.start).not.toHaveBeenCalled();
  });

  // A turn the server could not seed answers 503 SEED_FAILED, which must not read as a refusal:
  // starting over would delete the notebook the walk is in.
  it('keeps the saved walk when a turn could not be seeded (503)', async () => {
    transport.resume.mockRejectedValue(httpError(503));
    const launcher = renderLauncher();
    await act(() => launcher.current.resume('first-steps'));
    expect(toast.info).toHaveBeenCalledWith(RESUME_FAILED_NOTICE, { position: 'bottom-left' });
    expect(transport.start).not.toHaveBeenCalled();
  });

  it('keeps the saved walk when progress cannot be read', async () => {
    transport.progress.mockRejectedValue(new Error('Network Error'));
    const launcher = renderLauncher();
    await act(() => launcher.current.resume('first-steps'));
    expect(toast.info).toHaveBeenCalledWith(RESUME_FAILED_NOTICE, { position: 'bottom-left' });
    expect(transport.start).not.toHaveBeenCalled();
    expect(transport.resume).not.toHaveBeenCalled();
  });

  it('resumes at the saved step on the saved notebook', async () => {
    transport.resume.mockResolvedValue({ sessionId: 'old', version: 1, revision: 0 });
    const launcher = renderLauncher();
    await act(() => launcher.current.resume('first-steps'));
    expect(transport.start).not.toHaveBeenCalled();
    expect(navigate).toHaveBeenCalledWith({ to: '/notebooks/$id', params: { id: 'old' } });
    expect(changeSession).not.toHaveBeenCalled();
  });

  describe('resuming a walk saved off its notebook', () => {
    const activeWalk = () => tutorialStoreFor(CORE_TUTORIALS_API_BASE).getState().active;
    const resumeProjectsAt = async (stepId: string) => {
      transport.progress.mockResolvedValue({ projects: savedAt(stepId) });
      transport.resume.mockResolvedValue({ sessionId: 'walk', version: 1, revision: 0 });
      const { launcher } = renderLauncherWithClient([projects]);
      await act(() => launcher.current.resume('projects'));
    };
    const beginLive = (stepId: string) =>
      tutorialStoreFor(CORE_TUTORIALS_API_BASE)
        .getState()
        .begin({ moduleId: 'projects', sessionId: 'walk', stepId, version: 1, revision: 0 });

    it("opens the step's page, not the notebook, with the walk's notebook current so the card shows", async () => {
      await resumeProjectsAt('projects-files-tab');
      expect(activeWalk()?.stepId).toBe('projects-files-tab');
      expect(changeSession).toHaveBeenCalledWith('walk');
      expect(navigate).toHaveBeenCalledTimes(1);
      expect(navigate).toHaveBeenCalledWith({ to: '/projects' });
      expect(changeSession.mock.invocationCallOrder[0]).toBeLessThan(navigate.mock.invocationCallOrder[0]);
    });

    it('stays on a page under the step page, such as the project the user made', async () => {
      router.state.location.pathname = '/projects/p1';
      await resumeProjectsAt('projects-files-tab');
      expect(changeSession).toHaveBeenCalledWith('walk');
      expect(navigate).not.toHaveBeenCalled();
    });

    it('goes back from a dialog step the reload closed to the step that opens it, and says so', async () => {
      await resumeProjectsAt('projects-name');
      expect(activeWalk()?.stepId).toBe('projects-create');
      expect(toast).toHaveBeenCalledWith(LANDED_EARLIER_NOTICE);
      expect(navigate).toHaveBeenCalledWith({ to: '/projects' });
    });

    it("still opens the notebook for one of the walk's notebook steps", async () => {
      await resumeProjectsAt('projects-ask');
      expect(activeWalk()?.stepId).toBe('projects-ask');
      expect(toast).not.toHaveBeenCalledWith(LANDED_EARLIER_NOTICE);
      expect(changeSession).not.toHaveBeenCalled();
      expect(navigate).toHaveBeenCalledWith({ to: '/notebooks/$id', params: { id: 'walk' } });
    });

    it('opens the notebook for a step whose anchor is on no known page', async () => {
      await resumeProjectsAt('projects-renamed');
      expect(changeSession).not.toHaveBeenCalled();
      expect(navigate).toHaveBeenCalledWith({ to: '/notebooks/$id', params: { id: 'walk' } });
    });

    it('starts a stale saved step at the first step, on its notebook', async () => {
      await resumeProjectsAt('projects-gone');
      expect(activeWalk()?.stepId).toBe('projects-open');
      expect(navigate).toHaveBeenCalledWith({ to: '/notebooks/$id', params: { id: 'walk' } });
    });

    it("opens the step's page for a walk already running there, without asking the server", async () => {
      beginLive('projects-create');
      const { launcher } = renderLauncherWithClient([projects]);
      await act(() => launcher.current.resume('projects'));
      expect(transport.resume).not.toHaveBeenCalled();
      expect(changeSession).toHaveBeenCalledWith('walk');
      expect(navigate).toHaveBeenCalledTimes(1);
      expect(navigate).toHaveBeenCalledWith({ to: '/projects' });
    });

    describe('a step that shows on the profile Settings tab', () => {
      const resumeImportHistoryAt = async (stepId: string) => {
        transport.progress.mockResolvedValue({ 'import-history': savedAt(stepId) });
        transport.resume.mockResolvedValue({ sessionId: 'walk', version: 1, revision: 0 });
        const { launcher } = renderLauncherWithClient([importHistory]);
        await act(() => launcher.current.resume('import-history'));
      };

      it('opens the Settings tab, where the import button is', async () => {
        await resumeImportHistoryAt('import-history-open-importer');
        expect(navigate).toHaveBeenCalledTimes(1);
        expect(navigate).toHaveBeenCalledWith({ to: '/profile', search: { tab: 'settings' } });
      });

      it('opens the Settings tab for the unanchored step after the import button', async () => {
        await resumeImportHistoryAt('import-history-upload');
        expect(navigate).toHaveBeenCalledWith({ to: '/profile', search: { tab: 'settings' } });
      });

      it('opens the Settings tab when the user stands on the profile tab of the same page', async () => {
        router.state.location.pathname = '/profile';
        router.state.location.search = { tab: 'community' };
        await resumeImportHistoryAt('import-history-open-importer');
        expect(navigate).toHaveBeenCalledWith({ to: '/profile', search: { tab: 'settings' } });
      });

      it('stays when the user already stands on the Settings tab', async () => {
        router.state.location.pathname = '/profile';
        router.state.location.search = { tab: 'settings' };
        await resumeImportHistoryAt('import-history-open-importer');
        expect(changeSession).toHaveBeenCalledWith('walk');
        expect(navigate).not.toHaveBeenCalled();
      });
    });

    it('leaves a running walk on its page when the user already stands there', async () => {
      router.state.location.pathname = '/projects';
      beginLive('projects-create');
      const { launcher } = renderLauncherWithClient([projects]);
      await act(() => launcher.current.resume('projects'));
      expect(navigate).not.toHaveBeenCalled();
      expect(activeWalk()?.stepId).toBe('projects-create');
    });

    it('opens the notebook of a walk running on one of its notebook steps', async () => {
      beginLive('projects-ask');
      const { launcher } = renderLauncherWithClient([projects]);
      await act(() => launcher.current.resume('projects'));
      expect(changeSession).not.toHaveBeenCalled();
      expect(navigate).toHaveBeenCalledWith({ to: '/notebooks/$id', params: { id: 'walk' } });
    });
  });

  describe('the picker during a launch', () => {
    const openPicker = () => useTutorialPicker.getState().setOpen(true);
    const pickerOpen = () => useTutorialPicker.getState().open;
    const deferred = <T,>() => {
      let resolve!: (value: T) => void;
      const promise = new Promise<T>(r => (resolve = r));
      return { promise, resolve };
    };

    it('stays open until the resume resolves, then closes before the notebook opens', async () => {
      const pending = deferred<typeof started>();
      transport.resume.mockReturnValue(pending.promise);
      let openAtNavigate: boolean | undefined;
      navigate.mockImplementationOnce(async () => {
        openAtNavigate = pickerOpen();
        return undefined;
      });
      const launcher = renderLauncher();
      openPicker();
      let done!: Promise<void>;
      await act(async () => {
        done = launcher.current.resume('first-steps');
        await vi.waitFor(() => expect(transport.resume).toHaveBeenCalledTimes(1));
      });
      expect(pickerOpen()).toBe(true);
      expect(useTutorialPicker.getState().launching).toBe(true);
      await act(async () => {
        pending.resolve({ sessionId: 'old', version: 1, revision: 0 });
        await done;
      });
      expect(openAtNavigate).toBe(false);
      expect(pickerOpen()).toBe(false);
    });

    it('stays open while a start is pending, then closes before the notebook opens', async () => {
      const pending = deferred<typeof started>();
      transport.start.mockReturnValue(pending.promise);
      let openAtNavigate: boolean | undefined;
      navigate.mockImplementationOnce(async () => {
        openAtNavigate = pickerOpen();
        return undefined;
      });
      const launcher = renderLauncher();
      openPicker();
      let done!: Promise<void>;
      await act(async () => {
        done = launcher.current.start('first-steps');
        await vi.waitFor(() => expect(transport.start).toHaveBeenCalledTimes(1));
      });
      expect(pickerOpen()).toBe(true);
      await act(async () => {
        pending.resolve(started);
        await done;
      });
      expect(openAtNavigate).toBe(false);
      expect(pickerOpen()).toBe(false);
    });

    it('closes before opening the notebook of a walk that is already running', async () => {
      tutorialStoreFor(CORE_TUTORIALS_API_BASE)
        .getState()
        .begin({ moduleId: 'first-steps', sessionId: 'live', stepId: 'send', version: 1, revision: 0 });
      let openAtNavigate: boolean | undefined;
      navigate.mockImplementationOnce(async () => {
        openAtNavigate = pickerOpen();
        return undefined;
      });
      const launcher = renderLauncher();
      openPicker();
      await act(() => launcher.current.resume('first-steps'));
      expect(navigate).toHaveBeenCalledWith({ to: '/notebooks/$id', params: { id: 'live' } });
      expect(transport.resume).not.toHaveBeenCalled();
      expect(openAtNavigate).toBe(false);
      expect(pickerOpen()).toBe(false);
    });

    it('stays open for a retry when the resume fails and the saved walk is kept', async () => {
      transport.resume.mockRejectedValue(new Error('Network Error'));
      const launcher = renderLauncher();
      openPicker();
      await act(() => launcher.current.resume('first-steps'));
      expect(toast.info).toHaveBeenCalledWith(RESUME_FAILED_NOTICE, { position: 'bottom-left' });
      expect(pickerOpen()).toBe(true);
      expect(useTutorialPicker.getState().launching).toBe(false);
    });

    it('stays open for a retry when progress cannot be read', async () => {
      transport.progress.mockRejectedValue(new Error('Network Error'));
      const launcher = renderLauncher();
      openPicker();
      await act(() => launcher.current.resume('first-steps'));
      expect(pickerOpen()).toBe(true);
      expect(useTutorialPicker.getState().launching).toBe(false);
    });

    it('closes when the resume falls back to a fresh start', async () => {
      transport.resume.mockRejectedValue(httpError(409));
      const launcher = renderLauncher();
      openPicker();
      await act(() => launcher.current.resume('first-steps'));
      expect(toast.info).toHaveBeenCalledWith(RESUME_FELL_BACK_NOTICE, { position: 'bottom-left' });
      expect(pickerOpen()).toBe(false);
    });

    it('stays open for a retry when the start fails', async () => {
      transport.start.mockRejectedValue(new Error('Network Error'));
      const launcher = renderLauncher();
      openPicker();
      await act(() => launcher.current.start('first-steps'));
      expect(pickerOpen()).toBe(true);
      expect(useTutorialPicker.getState().launching).toBe(false);
    });

    it('stays open when the tutorial is unknown', async () => {
      const launcher = renderLauncher();
      openPicker();
      await act(() => launcher.current.start('no-such-tutorial'));
      expect(transport.start).not.toHaveBeenCalled();
      expect(pickerOpen()).toBe(true);
    });

    it('calls the transport once when resume is pressed again while it is pending', async () => {
      const pending = deferred<typeof started>();
      transport.resume.mockReturnValue(pending.promise);
      const launcher = renderLauncher();
      openPicker();
      let first!: Promise<void>;
      await act(async () => {
        first = launcher.current.resume('first-steps');
        await vi.waitFor(() => expect(transport.resume).toHaveBeenCalledTimes(1));
        await launcher.current.resume('first-steps');
      });
      expect(transport.resume).toHaveBeenCalledTimes(1);
      expect(pickerOpen()).toBe(true);
      await act(async () => {
        pending.resolve({ sessionId: 'old', version: 1, revision: 0 });
        await first;
      });
      expect(transport.resume).toHaveBeenCalledTimes(1);
    });
  });
});

describe('the progress prefetch when the picker opens', () => {
  const openPicker = () => act(async () => useTutorialPicker.getState().setOpen(true));

  it('fetches progress as the picker opens, and Resume then reuses it', async () => {
    transport.resume.mockResolvedValue({ sessionId: 'old', version: 1, revision: 0 });
    const launcher = renderLauncher();
    expect(transport.progress).not.toHaveBeenCalled();
    await openPicker();
    await vi.waitFor(() => expect(transport.progress).toHaveBeenCalledTimes(1));
    await act(() => new Promise(resolve => setTimeout(resolve, 20)));
    await act(() => launcher.current.resume('first-steps'));
    expect(transport.progress).toHaveBeenCalledTimes(1);
    expect(transport.resume).toHaveBeenCalledTimes(1);
    expect(navigate).toHaveBeenCalledWith({ to: '/notebooks/$id', params: { id: 'old' } });
  });

  it('reuses a prefetch that is still in flight when Resume is pressed', async () => {
    let release!: (value: Record<string, TutorialProgressEntry>) => void;
    transport.progress.mockReturnValue(new Promise(resolve => (release = resolve)));
    transport.resume.mockResolvedValue({ sessionId: 'old', version: 1, revision: 0 });
    const launcher = renderLauncher();
    await openPicker();
    let done!: Promise<void>;
    await act(async () => {
      done = launcher.current.resume('first-steps');
    });
    expect(transport.progress).toHaveBeenCalledTimes(1);
    expect(transport.resume).not.toHaveBeenCalled();
    await act(async () => {
      release({ 'first-steps': savedWalk });
      await done;
    });
    expect(transport.progress).toHaveBeenCalledTimes(1);
    expect(transport.resume).toHaveBeenCalledTimes(1);
  });

  it('still reads fresh progress on a resume with the picker closed, even with progress cached', async () => {
    transport.resume.mockResolvedValue({ sessionId: 'old', version: 1, revision: 0 });
    const { client, launcher } = renderLauncherWithClient();
    client.setQueryData(tutorialProgressKey('/api/tutorials'), { 'first-steps': savedWalk });
    await act(() => launcher.current.resume('first-steps'));
    expect(transport.progress).toHaveBeenCalledTimes(1);
    expect(transport.resume).toHaveBeenCalledTimes(1);
  });

  it('reads progress again for a Resume after the picker was closed and reopened', async () => {
    transport.resume.mockResolvedValue({ sessionId: 'old', version: 1, revision: 0 });
    const launcher = renderLauncher();
    await openPicker();
    await vi.waitFor(() => expect(transport.progress).toHaveBeenCalledTimes(1));
    await act(async () => useTutorialPicker.getState().setOpen(false));
    await act(() => launcher.current.resume('first-steps'));
    expect(transport.progress).toHaveBeenCalledTimes(2);
  });
});

describe('openingPromptOf', () => {
  const stepsOf = (steps: unknown[]) => ({ steps }) as unknown as Pick<TutorialRunModule, 'steps'>;
  const attach = { id: 'attach', type: 'attach', title: 'Add', body: '' };
  const ask = { id: 'ask', type: 'prompt', turn: 0, prompt: 'Hello?', title: 'Ask', body: '' };

  it('returns the prompt of a first step that sends turn 0', () => {
    expect(openingPromptOf(stepsOf([ask, { id: 'done', type: 'bridge' }]))).toBe('Hello?');
  });

  it('returns nothing when an attach step comes first, even if a later step sends turn 0', () => {
    expect(openingPromptOf(stepsOf([attach, ask]))).toBeUndefined();
  });

  it('returns nothing for a first prompt step that is not turn 0', () => {
    expect(openingPromptOf(stepsOf([{ ...ask, turn: 1 }]))).toBeUndefined();
  });

  it('returns nothing for a tutorial with no steps', () => {
    expect(openingPromptOf(stepsOf([]))).toBeUndefined();
  });
});
