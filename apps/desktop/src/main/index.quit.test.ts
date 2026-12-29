import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setTimeout as settlePromises } from 'node:timers/promises';
import type { EventEmitter } from 'node:events';
import type { ChatSessionStatusEvent } from '@shared/chat';
import type { InstalledAppOpenResult } from '@shared/installedApps';
import type { UpdateDeps } from './update';

const harness = vi.hoisted(() => {
  const shutdown = () => vi.fn(async (): Promise<void> => undefined);
  return {
    background: { shutdown: shutdown(), shutdownSync: vi.fn(), runningCount: vi.fn(() => 0) },
    mcp: { shutdown: shutdown(), shutdownSync: vi.fn() },
    terminals: { shutdown: shutdown(), shutdownSync: vi.fn(), runningCount: vi.fn(() => 0) },
    models: { runningCount: vi.fn(() => 0) },
    modelServers: { runningLocalServerCount: vi.fn(() => 0) },
    sessionStatuses: vi.fn<() => ChatSessionStatusEvent[]>(() => []),
    registerUpdates: vi.fn<(deps: UpdateDeps) => void>(),
    showMessageBox: vi.fn(async () => ({ response: 0, checkboxChecked: false })),
    clearCookiesOnQuit: shutdown(),
    purgeTemporarySessions: shutdown(),
    spareWorktrees: { dispose: shutdown() },
    stopLocalServers: shutdown(),
    disposeTown: vi.fn(),
    disposeConnectors: vi.fn(),
    initialize: shutdown(),
    runLiveEvaluation: vi.fn(async () => undefined),
    openInstalledApp: vi.fn<(appId: string) => Promise<InstalledAppOpenResult>>(async () => ({ status: 'opened' })),
    registerInstalledApps: vi.fn<() => Promise<unknown>>(),
    whenReady: vi.fn<() => Promise<void>>(),
    quit: vi.fn(),
    exit: vi.fn(),
    windows: [] as EventEmitter[],
    defaultSession: {},
    installCaptureGrant: vi.fn<(session: unknown, isAppRenderer: (id: number) => boolean) => void>(),
  };
});

vi.mock('./bootstrapIdentity', () => ({}));
vi.mock('../../build/icon.png?asset', () => ({ default: '' }));
vi.mock('../../build/icon-mac.png?asset', () => ({ default: '' }));
vi.mock('electron', async () => {
  const { EventEmitter } = await import('node:events');
  return {
    app: Object.assign(new EventEmitter(), {
      whenReady: harness.whenReady,
      getPath: () => '/unused',
      isPackaged: true,
      getVersion: () => '0.0.0',
      quit: harness.quit,
      exit: harness.exit,
    }),
    BrowserWindow: class extends EventEmitter {
      constructor() {
        super();
        harness.windows.push(this);
      }
      webContents = { id: harness.windows.length, setWindowOpenHandler: vi.fn(), on: vi.fn(), once: vi.fn() };
      loadFile = vi.fn();
    },
    ipcMain: {
      handle: vi.fn(),
      handleOnce: vi.fn(),
      on: vi.fn(),
      once: vi.fn(),
      addListener: vi.fn(),
      prependListener: vi.fn(),
      prependOnceListener: vi.fn(),
      removeListener: vi.fn(),
      off: vi.fn(),
    },
    screen: { getAllDisplays: () => [] },
    session: { defaultSession: harness.defaultSession },
    shell: {},
    dialog: { showMessageBox: harness.showMessageBox },
  };
});
vi.mock('./account', () => ({ registerAccount: vi.fn() }));
vi.mock('./dictation/captureGrant', () => ({ installCaptureGrant: harness.installCaptureGrant }));
vi.mock('./auth', () => ({
  registerAuth: () => ({ getState: () => ({}), initialize: harness.initialize }),
  onAuthStateChanged: vi.fn(),
}));
vi.mock('./chat/liveEvaluation', () => ({ runLiveEvaluation: harness.runLiveEvaluation }));
vi.mock('./attention', () => ({
  registerAttention: () => ({ watchNeedsYou: () => ({}) }),
}));
vi.mock('./usage', () => ({ registerUsage: vi.fn(), registerLocalUsage: vi.fn() }));
vi.mock('./connectors', () => ({ registerConnectors: () => harness.disposeConnectors }));
vi.mock('./town', () => ({ registerTown: () => harness.disposeTown }));
vi.mock('./town/townKeys', () => ({ attachTownKeys: vi.fn() }));
vi.mock('./fleet', () => ({
  registerFleet: () => ({ dispose: vi.fn() }),
}));
vi.mock('./models', () => ({ registerModels: () => harness.models }));
vi.mock('./terminal', () => ({ registerTerminals: () => harness.terminals }));
vi.mock('./update', () => ({ registerUpdates: harness.registerUpdates }));
vi.mock('./devlog', () => ({
  registerDevLog: vi.fn(),
  attachDevLogShortcut: vi.fn(),
  closeDevLogWindow: vi.fn(),
}));
vi.mock('./logFile', () => ({ persistConsoleWarnings: vi.fn() }));
vi.mock('./appMenu', () => ({ registerAppMenu: vi.fn() }));
vi.mock('./rendererErrors', () => ({ registerRendererErrorLog: vi.fn() }));
vi.mock('./singleInstance', () => ({ claimSingleInstance: () => true }));
vi.mock('./mainWindowState', () => ({
  MainWindowStateStore: class {
    load = vi.fn(async () => undefined);
    current = () => ({ bounds: null, maximized: false });
  },
  initialMainWindowPlacement: () => ({ bounds: { width: 1280, height: 860 }, maximized: false }),
  trackMainWindowState: vi.fn(),
}));
vi.mock('./windows', () => ({ appWindows: () => harness.windows }));
// resetModules re-evaluates the real watch's import graph before every test, about 100ms each.
vi.mock('./watch', () => ({
  registerWatch: () => ({
    closeMini: vi.fn(),
    start: async () => undefined,
    scopeChanged: vi.fn(),
  }),
}));
vi.mock('./chat/sessionScope', () => ({ sessionScopeFor: () => null, sessionScopeForChat: () => null }));
vi.mock('./chat/browser/browserScope', () => ({ closeBrowsersOnScopeChange: vi.fn() }));
vi.mock('./chat/tools/userPath', () => ({ resolveUserPath: vi.fn() }));
vi.mock('./privilegedSchemes', () => ({ registerPrivilegedSchemes: vi.fn() }));
vi.mock('./apps', () => ({ registerInstalledApps: harness.registerInstalledApps }));
vi.mock('./mods', () => ({ registerSkins: vi.fn() }));
vi.mock('./orchestrateMini', () => ({
  registerOrchestrateMini: () => ({
    isOpen: () => false,
    toggle: vi.fn(),
    close: vi.fn(),
    onOpenChanged: vi.fn(),
    start: async () => undefined,
  }),
}));
vi.mock('./host/registerHostConnections', () => ({ registerHostConnections: vi.fn() }));
vi.mock('./localHost', () => ({ registerLocalHost: () => ({ sessions: { dispose: vi.fn() }, usage: {} }) }));
vi.mock('./host/remote/registerSshHosts', () => ({ registerSshHosts: () => ({ dispose: vi.fn() }) }));
vi.mock('./chat', () => ({
  registerChat: () => ({
    service: { sessionStatuses: harness.sessionStatuses, purgeTemporarySessions: harness.purgeTemporarySessions },
    background: harness.background,
    mcp: harness.mcp,
    modelServers: harness.modelServers,
    browser: { clearCookiesOnQuit: harness.clearCookiesOnQuit },
    spareWorktrees: harness.spareWorktrees,
    stopLocalServers: harness.stopLocalServers,
    claudeImport: { start: vi.fn() },
  }),
  shrinkImage: () => null,
  pickAttachmentFiles: async () => [],
}));

import { app } from 'electron';

const cleanupTasks = [
  harness.background.shutdown,
  harness.mcp.shutdown,
  harness.terminals.shutdown,
  harness.clearCookiesOnQuit,
  harness.spareWorktrees.dispose,
  harness.stopLocalServers,
  harness.purgeTemporarySessions,
];
const originalPlatform = process.platform;

describe('application quit', () => {
  beforeEach(async () => {
    vi.resetModules();
    harness.quit.mockReset();
    harness.exit.mockReset();
    harness.initialize.mockReset().mockResolvedValue(undefined);
    harness.runLiveEvaluation.mockReset().mockResolvedValue(undefined);
    harness.windows.length = 0;
    harness.openInstalledApp.mockClear();
    harness.registerInstalledApps.mockReset().mockResolvedValue({ open: harness.openInstalledApp });
    harness.whenReady.mockReset().mockResolvedValue(undefined);
    harness.installCaptureGrant.mockReset();
    harness.sessionStatuses.mockReset().mockReturnValue([]);
    harness.registerUpdates.mockReset();
    harness.disposeTown.mockReset();
    harness.disposeConnectors.mockReset();
    harness.showMessageBox.mockReset().mockResolvedValue({ response: 0, checkboxChecked: false });
    harness.background.runningCount.mockReset().mockReturnValue(0);
    harness.terminals.runningCount.mockReset().mockReturnValue(0);
    harness.models.runningCount.mockReset().mockReturnValue(0);
    harness.modelServers.runningLocalServerCount.mockReset().mockReturnValue(0);
    for (const task of cleanupTasks) task.mockReset().mockResolvedValue(undefined);
    app.removeAllListeners();
    Object.defineProperty(process, 'platform', { value: originalPlatform });
    vi.spyOn(process, 'on').mockReturnValue(process);
    vi.useFakeTimers({ toFake: ['setImmediate'] });
    await import('./index');
    // The window opens once its saved placement has loaded, a few promise turns into whenReady.
    await vi.waitFor(() => expect(harness.windows.length).toBeGreaterThan(0));
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    Object.defineProperty(process, 'platform', { value: originalPlatform });
    app.removeAllListeners();
  });

  function requestQuit() {
    const event = { preventDefault: vi.fn() };
    app.emit('before-quit', event);
    return event;
  }

  /** A fresh import of main, for tests that must arrange start-up before it runs. */
  async function relaunch() {
    vi.resetModules();
    app.removeAllListeners();
    harness.windows.length = 0;
    await import('./index');
  }

  function openLink() {
    app.emit('open-url', { preventDefault: vi.fn() }, 'bike4mind://open-app/my-app');
  }

  it('narrows microphone capture on the default session to the app windows', async () => {
    expect(harness.installCaptureGrant).toHaveBeenCalledOnce();
    const [session, isAppRenderer] = harness.installCaptureGrant.mock.calls[0];
    const { id } = (harness.windows[0] as unknown as { webContents: { id: number } }).webContents;
    expect(session).toBe(harness.defaultSession);
    expect(isAppRenderer(id)).toBe(true);
    expect(isAppRenderer(id + 100)).toBe(false);
  });

  it('opens a linked app only once authentication is restored', async () => {
    const restore = Promise.withResolvers<void>();
    harness.initialize.mockReturnValue(restore.promise);
    await relaunch();
    openLink();
    await vi.waitFor(() => expect(harness.windows.length).toBeGreaterThan(0));
    await settlePromises(0);
    expect(harness.openInstalledApp).not.toHaveBeenCalled();

    restore.resolve();
    await vi.waitFor(() => expect(harness.openInstalledApp).toHaveBeenCalledExactlyOnceWith('my-app'));
  });

  it('holds a link that arrives before the app is ready', async () => {
    const ready = Promise.withResolvers<void>();
    harness.whenReady.mockReturnValue(ready.promise);
    await relaunch();
    openLink();
    ready.resolve();
    await vi.waitFor(() => expect(harness.openInstalledApp).toHaveBeenCalledExactlyOnceWith('my-app'));
  });

  it('still hands a linked app to the runtime when restoring authentication fails', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    harness.initialize.mockRejectedValue(new Error('restore failed'));
    await relaunch();
    openLink();
    await vi.waitFor(() => expect(harness.openInstalledApp).toHaveBeenCalledExactlyOnceWith('my-app'));
  });

  it('opens no linked app when installed apps fail to start', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const failure = new Error('start-up failed');
    harness.registerInstalledApps.mockRejectedValueOnce(failure);
    await relaunch();
    openLink();
    await vi.waitFor(() => expect(harness.windows.length).toBeGreaterThan(0));
    await settlePromises(0);
    expect(error).toHaveBeenCalledWith('Installed apps failed to start', failure);
    expect(harness.openInstalledApp).not.toHaveBeenCalled();
  });

  it('logs a linked app that could not be opened', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const failure = new Error('disk full');
    harness.openInstalledApp.mockRejectedValueOnce(failure);
    await settlePromises(0);
    openLink();
    await settlePromises(0);
    expect(error).toHaveBeenCalledWith('INSTALLED APPS: could not open a linked app', failure);
  });

  it('logs why a linked app was refused', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    harness.openInstalledApp.mockResolvedValueOnce({
      status: 'refused',
      refusal: { reason: 'not_installed' },
    });
    await settlePromises(0);
    app.emit('open-url', { preventDefault: vi.fn() }, 'bike4mind://open-app/my-app');
    await settlePromises(0);
    expect(warn).toHaveBeenCalledWith('INSTALLED APPS: link refused: not_installed');
  });

  it('opens no linked app while a quit is under way', async () => {
    harness.background.runningCount.mockReturnValue(1);
    harness.showMessageBox.mockReturnValue(Promise.withResolvers<never>().promise);
    await settlePromises(0);
    requestQuit();
    app.emit('open-url', { preventDefault: vi.fn() }, 'bike4mind://open-app/my-app');
    await settlePromises(0);
    expect(harness.openInstalledApp).not.toHaveBeenCalled();
  });

  it('opens no linked app while quit cleanup is running', async () => {
    harness.mcp.shutdown.mockReturnValue(Promise.withResolvers<void>().promise);
    await settlePromises(0);
    requestQuit();
    openLink();
    await settlePromises(0);
    expect(harness.openInstalledApp).not.toHaveBeenCalled();
  });

  it('logs why a helper process ended', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    app.emit('child-process-gone', {}, { type: 'GPU', reason: 'crashed', exitCode: 5 });
    expect(warn).toHaveBeenCalledExactlyOnceWith('PROCESS: GPU ended: crashed, exit code 5');
  });

  it('restores authentication before bootstrapping with evaluation disabled', async () => {
    await vi.waitFor(() => expect(harness.runLiveEvaluation).toHaveBeenCalledOnce());
    expect(harness.initialize).toHaveBeenCalledOnce();
    expect(harness.runLiveEvaluation).toHaveBeenCalledWith(
      expect.objectContaining({ initialize: harness.initialize }),
      expect.any(String),
      false,
      undefined,
      { finalPhase: false, recoverRunId: undefined }
    );
    expect(harness.initialize.mock.invocationCallOrder[0]).toBeLessThan(
      harness.runLiveEvaluation.mock.invocationCallOrder[0]
    );
    expect(harness.quit).not.toHaveBeenCalled();
  });

  it('exits non-zero once an opted-in live evaluation is refused, and never when not opted in', async () => {
    expect(harness.exit).not.toHaveBeenCalled();
    vi.resetModules();
    harness.runLiveEvaluation.mockResolvedValue({
      status: 'server-administrative-authorization-required',
      reason: 'Add the account to the allowlist.',
    } as never);
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const argv = process.argv;
    process.argv = [...argv, '--controlled-cost-evaluation-live'];
    try {
      await import('./index');
      await vi.waitFor(() => expect(harness.exit).toHaveBeenCalledWith(1));
    } finally {
      process.argv = argv;
    }
    expect(error).toHaveBeenCalledWith(expect.stringContaining('Add the account to the allowlist.'));
  });

  it('resumes a single quit on a new event-loop turn after cleanup', async () => {
    const cleanup = Promise.withResolvers<void>();
    harness.mcp.shutdown.mockReturnValue(cleanup.promise);
    const event = requestQuit();

    expect(event.preventDefault).toHaveBeenCalledOnce();
    expect(harness.showMessageBox).not.toHaveBeenCalled();
    expect(harness.disposeTown).toHaveBeenCalledOnce();
    expect(harness.disposeConnectors).toHaveBeenCalledOnce();
    for (const task of cleanupTasks) expect(task).toHaveBeenCalledOnce();
    await vi.runAllTimersAsync();
    expect(harness.quit).not.toHaveBeenCalled();

    cleanup.resolve();
    await settlePromises(0);
    expect(harness.quit).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(1);

    await vi.runAllTimersAsync();
    expect(harness.quit).toHaveBeenCalledOnce();
    expect(requestQuit().preventDefault).not.toHaveBeenCalled();
    for (const task of cleanupTasks) expect(task).toHaveBeenCalledOnce();
  });

  it('still defers the resumed quit if cleanup fails', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    harness.mcp.shutdown.mockRejectedValue(new Error('Connection already closed'));
    requestQuit();
    await settlePromises(0);
    expect(harness.quit).not.toHaveBeenCalled();

    await vi.runAllTimersAsync();
    expect(harness.quit).toHaveBeenCalledOnce();
    expect(console.warn).toHaveBeenCalledWith('QUIT: cleanup failed', expect.any(Error));
  });

  const busyCases = [
    {
      name: 'active agents',
      setup: () => harness.sessionStatuses.mockReturnValue([{ sessionId: 'agent', status: 'processing' }]),
      detail: '1 session is still working.',
    },
    {
      name: 'pending approvals',
      setup: () => harness.sessionStatuses.mockReturnValue([{ sessionId: 'agent', status: 'needs-action' }]),
      detail: '1 session is waiting for you.',
    },
    {
      name: 'background commands',
      setup: () => harness.background.runningCount.mockReturnValue(2),
      detail: '2 background processes are running.',
    },
    {
      name: 'terminals',
      setup: () => harness.terminals.runningCount.mockReturnValue(1),
      detail: '1 terminal session is open.',
    },
    {
      name: 'model downloads',
      setup: () => harness.models.runningCount.mockReturnValue(1),
      detail: '1 model download is active.',
    },
    {
      name: 'Desktop model servers',
      setup: () => harness.modelServers.runningLocalServerCount.mockReturnValue(1),
      detail: '1 model server is running.',
    },
  ];

  it.each(busyCases)('keeps $name running when the user cancels', async ({ setup, detail }) => {
    setup();
    expect(requestQuit().preventDefault).toHaveBeenCalledOnce();
    await settlePromises(0);
    await vi.runAllTimersAsync();

    expect(harness.showMessageBox).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        detail: expect.stringContaining(detail),
        buttons: ['Keep Running', 'Quit Anyway'],
        defaultId: 0,
        cancelId: 0,
      })
    );
    for (const task of cleanupTasks) expect(task).not.toHaveBeenCalled();
    expect(harness.disposeTown).not.toHaveBeenCalled();
    expect(harness.disposeConnectors).not.toHaveBeenCalled();
    expect(harness.quit).not.toHaveBeenCalled();

    requestQuit();
    expect(harness.showMessageBox).toHaveBeenCalledTimes(2);
    await settlePromises(0);
  });

  it('does not let repeated quit requests bypass an open confirmation or pending cleanup', async () => {
    harness.background.runningCount.mockReturnValue(1);
    const confirmation = Promise.withResolvers<{ response: number; checkboxChecked: boolean }>();
    harness.showMessageBox.mockReturnValue(confirmation.promise);
    const cleanup = Promise.withResolvers<void>();
    harness.mcp.shutdown.mockReturnValue(cleanup.promise);

    requestQuit();
    expect(requestQuit().preventDefault).toHaveBeenCalledOnce();
    expect(harness.showMessageBox).toHaveBeenCalledOnce();
    for (const task of cleanupTasks) expect(task).not.toHaveBeenCalled();

    confirmation.resolve({ response: 1, checkboxChecked: false });
    await settlePromises(0);
    expect(requestQuit().preventDefault).toHaveBeenCalledOnce();
    await vi.runAllTimersAsync();
    expect(harness.quit).not.toHaveBeenCalled();
    for (const task of cleanupTasks) expect(task).toHaveBeenCalledOnce();

    cleanup.resolve();
    await settlePromises(0);
    expect(harness.quit).not.toHaveBeenCalled();
    await vi.runAllTimersAsync();
    expect(harness.quit).toHaveBeenCalledOnce();
    expect(requestQuit().preventDefault).not.toHaveBeenCalled();
    expect(harness.showMessageBox).toHaveBeenCalledOnce();
  });

  it('keeps work running and allows another request if the dialog fails', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    harness.background.runningCount.mockReturnValue(1);
    harness.showMessageBox.mockRejectedValueOnce(new Error('Dialog unavailable'));
    requestQuit();
    await settlePromises(0);
    for (const task of cleanupTasks) expect(task).not.toHaveBeenCalled();
    expect(harness.disposeTown).not.toHaveBeenCalled();
    expect(harness.disposeConnectors).not.toHaveBeenCalled();
    expect(harness.quit).not.toHaveBeenCalled();
    expect(console.warn).toHaveBeenCalledWith('QUIT: could not prepare to quit', expect.any(Error));
    requestQuit();
    expect(harness.showMessageBox).toHaveBeenCalledTimes(2);
    await settlePromises(0);
  });

  it('reuses the same activity report for updates and bypasses a second prompt after updater cleanup', async () => {
    harness.sessionStatuses.mockReturnValue([{ sessionId: 'agent', status: 'processing' }]);
    harness.background.runningCount.mockReturnValue(2);
    harness.terminals.runningCount.mockReturnValue(3);
    harness.models.runningCount.mockReturnValue(4);
    harness.modelServers.runningLocalServerCount.mockReturnValue(5);
    const deps = harness.registerUpdates.mock.calls[0][0];
    expect(deps.busy()).toEqual({
      replying: 1,
      awaitingApproval: 0,
      background: 2,
      terminals: 3,
      modelDownloads: 4,
      modelServers: 5,
    });
    await deps.prepareQuit();
    expect(requestQuit().preventDefault).not.toHaveBeenCalled();
    expect(harness.showMessageBox).not.toHaveBeenCalled();
    expect(harness.disposeTown).toHaveBeenCalledOnce();
    expect(harness.disposeConnectors).toHaveBeenCalledOnce();
    for (const task of cleanupTasks) expect(task).toHaveBeenCalledOnce();
  });

  it('tells installed apps to open windows only while no quit is under way', async () => {
    const [{ canOpenWindow }] = harness.registerInstalledApps.mock.calls[0] as unknown as [
      { canOpenWindow: () => boolean },
    ];
    expect(canOpenWindow()).toBe(true);

    harness.background.runningCount.mockReturnValue(1);
    const confirmation = Promise.withResolvers<{ response: number; checkboxChecked: boolean }>();
    harness.showMessageBox.mockReturnValue(confirmation.promise);
    requestQuit();
    expect(canOpenWindow()).toBe(false);

    confirmation.resolve({ response: 0, checkboxChecked: false });
    await settlePromises(0);
    expect(canOpenWindow()).toBe(true);

    harness.mcp.shutdown.mockReturnValue(Promise.withResolvers<void>().promise);
    harness.showMessageBox.mockResolvedValue({ response: 1, checkboxChecked: false });
    requestQuit();
    await settlePromises(0);
    expect(canOpenWindow()).toBe(false);
  });

  it('opens linked apps and cleans up again after an update install fails', async () => {
    const deps = harness.registerUpdates.mock.calls[0][0];
    await deps.prepareQuit();
    deps.installFailed?.();
    openLink();
    await settlePromises(0);
    expect(harness.openInstalledApp).toHaveBeenCalledExactlyOnceWith('my-app');

    expect(requestQuit().preventDefault).toHaveBeenCalledOnce();
    await settlePromises(0);
    for (const task of cleanupTasks) expect(task).toHaveBeenCalledTimes(2);
  });

  it('does not block process termination on a pending confirmation', async () => {
    harness.background.runningCount.mockReturnValue(1);
    const confirmation = Promise.withResolvers<{ response: number; checkboxChecked: boolean }>();
    harness.showMessageBox.mockReturnValue(confirmation.promise);
    requestQuit();
    harness.quit.mockImplementation(() => {
      requestQuit();
    });
    const terminate = vi.mocked(process.on).mock.calls.find(([signal]) => signal === 'SIGTERM')?.[1];
    expect(terminate).toBeDefined();
    terminate?.();
    await settlePromises(0);
    await vi.runAllTimersAsync();
    for (const task of cleanupTasks) expect(task).toHaveBeenCalledOnce();
    confirmation.resolve({ response: 0, checkboxChecked: false });
    await settlePromises(0);
    expect(requestQuit().preventDefault).not.toHaveBeenCalled();
    expect(harness.showMessageBox).toHaveBeenCalledOnce();
  });

  it('waits for the rest of cleanup even if one cleanup task fails', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    harness.mcp.shutdown.mockRejectedValue(new Error('Already closed'));
    const cleanup = Promise.withResolvers<void>();
    harness.terminals.shutdown.mockReturnValue(cleanup.promise);
    requestQuit();
    await settlePromises(0);
    await vi.runAllTimersAsync();
    expect(harness.quit).not.toHaveBeenCalled();
    cleanup.resolve();
    await settlePromises(0);
    await vi.runAllTimersAsync();
    expect(harness.quit).toHaveBeenCalledOnce();
  });

  it('keeps the last window open on Windows or Linux if the user cancels quitting', async () => {
    Object.defineProperty(process, 'platform', { value: 'linux' });
    harness.background.runningCount.mockReturnValue(1);
    harness.quit.mockImplementation(() => {
      requestQuit();
    });
    const event = { preventDefault: vi.fn() };
    harness.windows[0].emit('close', event);
    expect(event.preventDefault).toHaveBeenCalledOnce();
    expect(harness.showMessageBox).toHaveBeenCalledOnce();
    await settlePromises(0);
    for (const task of cleanupTasks) expect(task).not.toHaveBeenCalled();

    harness.showMessageBox.mockResolvedValue({ response: 1, checkboxChecked: false });
    harness.windows[0].emit('close', { preventDefault: vi.fn() });
    await settlePromises(0);
    await vi.runAllTimersAsync();
    const approved = { preventDefault: vi.fn() };
    harness.windows[0].emit('close', approved);
    expect(approved.preventDefault).not.toHaveBeenCalled();
  });

  it('still closes a macOS window without quitting or prompting', () => {
    Object.defineProperty(process, 'platform', { value: 'darwin' });
    harness.background.runningCount.mockReturnValue(1);
    const event = { preventDefault: vi.fn() };
    harness.windows[0].emit('close', event);
    expect(event.preventDefault).not.toHaveBeenCalled();
    expect(harness.quit).not.toHaveBeenCalled();
    expect(harness.showMessageBox).not.toHaveBeenCalled();
  });

  it('does not let a failed stale dialog undo updater cleanup', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    harness.background.runningCount.mockReturnValue(1);
    const confirmation = Promise.withResolvers<{ response: number; checkboxChecked: boolean }>();
    harness.showMessageBox.mockReturnValue(confirmation.promise);
    requestQuit();
    await harness.registerUpdates.mock.calls[0][0].prepareQuit();
    confirmation.reject(new Error('Dialog closed during install'));
    await settlePromises(0);
    expect(requestQuit().preventDefault).not.toHaveBeenCalled();
    for (const task of cleanupTasks) expect(task).toHaveBeenCalledOnce();
  });
});
