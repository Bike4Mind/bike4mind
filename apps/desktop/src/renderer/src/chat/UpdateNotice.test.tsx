// @vitest-environment jsdom
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { CssVarsProvider } from '@mui/joy/styles';
import {
  initialUpdateState,
  reduceUpdate,
  type UpdateBusyReport,
  type UpdateCheckReply,
  type UpdateInstallResult,
  type UpdateState,
} from '@shared/update';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AppUpdateNotice, UpdateNotice, type UpdateNoticeActions } from './UpdateNotice';
import { MIN_SCAN_MS, requestUpdateCheck, takeUpdateCheckRequest } from './UpdateCheckStatus';
import { useAppUpdate, type AppUpdateController } from './useAppUpdate';
import { UpdateSettings } from './UpdateSettings';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// jsdom ships no matchMedia, and Joy's colour-scheme provider asks for one on mount.
window.matchMedia ??= ((query: string) => ({
  matches: false,
  media: query,
  onchange: null,
  addListener: () => {},
  removeListener: () => {},
  addEventListener: () => {},
  removeEventListener: () => {},
  dispatchEvent: () => false,
})) as typeof window.matchMedia;

const RELEASE = 'https://github.com/acme/desktop-dist/releases/tag/desktop-v0.2.0';
const BUSY: UpdateBusyReport = { replying: 1, awaitingApproval: 0, background: 0 };

function offered(version: string, extra: Partial<UpdateState> = {}): UpdateState {
  return {
    ...reduceUpdate(initialUpdateState('0.1.10', true), { type: 'available', version, at: 1 }),
    releaseUrl: RELEASE,
    ...extra,
  };
}

function actionsFor(extra: Partial<UpdateNoticeActions> = {}): UpdateNoticeActions {
  return {
    blockedBy: null,
    downloadFailed: false,
    download: vi.fn(),
    install: vi.fn(async () => false),
    dismissBlock: vi.fn(),
    ...extra,
  };
}

let root: Root | null = null;
let host: HTMLElement | null = null;

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
});

async function render(node: ReactNode) {
  act(() => root?.unmount());
  host?.remove();
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => {
    root?.render(<CssVarsProvider>{node}</CssVarsProvider>);
  });
}

function mount(
  state: UpdateState,
  options: {
    onOpenRelease?: (url: string) => void;
    onDismiss?: (v: string) => void;
    actions?: UpdateNoticeActions;
  } = {}
) {
  return render(
    <UpdateNotice
      state={state}
      onOpenRelease={options.onOpenRelease ?? (() => {})}
      onDismiss={options.onDismiss ?? (() => {})}
      actions={options.actions}
    />
  );
}

function byTestId(id: string): HTMLElement | null {
  return document.querySelector(`[data-testid="${id}"]`);
}

describe('UpdateNotice', () => {
  it('anchors to its containing region when the chat reserves space above the composer', async () => {
    await render(<UpdateNotice state={offered('0.2.0')} onOpenRelease={() => {}} onDismiss={() => {}} contained />);
    const style = getComputedStyle(byTestId('update-notice') as HTMLElement);
    expect(style.position).toBe('absolute');
    expect(style.bottom).toBe('12px');
    expect(style.right).toBe('12px');
  });

  it('announces the newer version and opens its release page', async () => {
    const onOpenRelease = vi.fn();
    await mount(offered('0.2.0'), { onOpenRelease });

    expect(byTestId('update-notice-title')?.textContent).toBe('Update available');
    expect(byTestId('update-notice-version-text')?.textContent).toBe('Bike4Mind 0.2.0');
    act(() => byTestId('update-notice-release-link')?.click());
    expect(onOpenRelease).toHaveBeenCalledWith(RELEASE);
  });

  it('dismisses for the version it shows', async () => {
    const onDismiss = vi.fn();
    await mount(offered('0.2.0'), { onDismiss });

    act(() => byTestId('update-notice-dismiss-btn')?.click());
    expect(onDismiss).toHaveBeenCalledWith('0.2.0');
  });

  it('stays hidden for a dismissed version, and shows again for a later one', async () => {
    await mount(offered('0.2.0', { dismissedVersion: '0.2.0' }));
    expect(byTestId('update-notice')).toBeNull();

    await mount(offered('0.3.0', { dismissedVersion: '0.2.0' }));
    expect(byTestId('update-notice-version-text')?.textContent).toBe('Bike4Mind 0.3.0');
  });

  it('renders nothing when updates are off, as in pnpm dev', async () => {
    await mount(initialUpdateState('0.1.10', false));
    expect(byTestId('update-notice')).toBeNull();
  });

  it('omits the link when the feed has no known release page', async () => {
    await mount(offered('0.2.0', { releaseUrl: null }));
    expect(byTestId('update-notice')).not.toBeNull();
    expect(byTestId('update-notice-release-link')).toBeNull();
  });

  it('only informs when it is given no update actions', async () => {
    await mount(offered('0.2.0'));
    expect(byTestId('update-notice-release-link')?.textContent).toBe('Release notes and download');
    expect(byTestId('update-notice-download-btn')).toBeNull();
    expect(byTestId('update-notice-install-btn')).toBeNull();
  });
});

describe('UpdateNotice with in-app updates', () => {
  it('starts the download from the offer', async () => {
    const actions = actionsFor();
    await mount(offered('0.2.0'), { actions });

    expect(byTestId('update-notice-release-link')?.textContent).toBe('Release notes');
    act(() => byTestId('update-notice-download-btn')?.click());
    expect(actions.download).toHaveBeenCalledTimes(1);
  });

  it('follows the download with the version and percent, and offers no dismiss while it runs', async () => {
    const downloading = reduceUpdate(reduceUpdate(offered('0.2.0'), { type: 'download-started' }), {
      type: 'progress',
      percent: 40,
    });
    await mount(downloading, { actions: actionsFor() });

    expect(byTestId('update-notice-title')?.textContent).toBe('Downloading update');
    expect(byTestId('update-notice-version-text')?.textContent).toBe('Bike4Mind 0.2.0');
    expect(byTestId('update-notice-percent-text')?.textContent).toBe('40%');
    expect(byTestId('update-notice-progress')?.getAttribute('aria-valuenow')).toBe('40');
    expect(byTestId('update-notice-dismiss-btn')).toBeNull();
    expect(byTestId('update-notice-download-btn')).toBeNull();
  });

  it('asks for a restart once the update is downloaded', async () => {
    const actions = actionsFor();
    await mount(offered('0.2.0', { status: 'ready', percent: 100 }), { actions });

    expect(byTestId('update-notice-title')?.textContent).toBe('Ready to install');
    expect(byTestId('update-notice-version-text')?.textContent).toBe('Bike4Mind 0.2.0');
    expect(byTestId('update-notice-dismiss-btn')).toBeNull();
    act(() => byTestId('update-notice-install-btn')?.click());
    expect(actions.install).toHaveBeenCalledWith(false);
  });

  it('names the work a restart would end before restarting anyway', async () => {
    const actions = actionsFor({ blockedBy: BUSY });
    await mount(offered('0.2.0', { status: 'ready', percent: 100 }), { actions });

    expect(byTestId('update-notice-install-btn')).toBeNull();
    expect(byTestId('update-busy-alert')?.textContent).toContain('1 session is still working.');
    act(() => byTestId('update-keep-btn')?.click());
    expect(actions.dismissBlock).toHaveBeenCalledTimes(1);
    act(() => byTestId('update-force-install-btn')?.click());
    expect(actions.install).toHaveBeenCalledWith(true);
  });

  it('keeps a started download and a staged update on screen after the offer was dismissed', async () => {
    const declined = offered('0.2.0', { dismissedVersion: '0.2.0' });
    await mount(reduceUpdate(declined, { type: 'download-started' }), { actions: actionsFor() });
    expect(byTestId('update-notice-progress')).not.toBeNull();

    await mount({ ...declined, status: 'ready', percent: 100 }, { actions: actionsFor() });
    expect(byTestId('update-notice-install-btn')).not.toBeNull();
  });

  it('says when a download did not finish and offers it again, even for a dismissed offer', async () => {
    const actions = actionsFor({ downloadFailed: true });
    await mount(offered('0.2.0', { dismissedVersion: '0.2.0' }), { actions });

    expect(byTestId('update-notice-error-text')?.textContent).toBe('The download did not finish.');
    expect(byTestId('report-this-btn')).not.toBeNull();
    expect(byTestId('update-notice-download-btn')?.textContent).toBe('Try again');
    act(() => byTestId('update-notice-download-btn')?.click());
    expect(actions.download).toHaveBeenCalledTimes(1);
  });

  it('floats in the bottom-right corner with a 12px inset', async () => {
    await mount(offered('0.2.0'), { actions: actionsFor() });
    const style = getComputedStyle(byTestId('update-notice') as HTMLElement);

    expect(style.position).toBe('fixed');
    expect(style.top).toBe('auto');
    expect(style.right).toBe('12px');
    expect(style.left).toBe('auto');
    expect(style.bottom).toBe('12px');
  });
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => {
    resolve = done;
  });
  return { promise, resolve };
}

describe('AppUpdateNotice', () => {
  function stubBridge(initial: UpdateState) {
    let push: (state: UpdateState) => void = () => {};
    const bridge = {
      getState: vi.fn(async () => initial),
      onStateChanged: vi.fn((listener: (state: UpdateState) => void) => {
        push = listener;
        return () => {};
      }),
      check: vi.fn(async (): Promise<UpdateCheckReply> => ({ result: 'checked', state: initial })),
      download: vi.fn(async () => {}),
      dismiss: vi.fn(async () => {}),
      install: vi.fn(async (): Promise<UpdateInstallResult> => ({ ok: false, reason: 'not-ready' })),
    };
    (window as unknown as { b4m: unknown }).b4m = {
      update: bridge,
      shell: { openExternal: vi.fn() },
      whatsNew: { getLaunchInfo: () => new Promise(() => {}) },
    };
    return { bridge, push: (state: UpdateState) => push(state) };
  }

  it('shows loading, keeps a pushed check over a stale snapshot and reopens with the result', async () => {
    const idle = initialUpdateState('0.1.10', true);
    const checking = reduceUpdate(idle, { type: 'check-started' });
    const upToDate = reduceUpdate(checking, { type: 'up-to-date', at: 1 });
    const { bridge, push } = stubBridge(idle);
    const snapshot = deferred<UpdateState>();
    bridge.getState.mockReturnValueOnce(snapshot.promise);
    const Wired = () => <UpdateSettings controller={useAppUpdate()} />;

    await render(<Wired />);
    expect(byTestId('update-body')?.textContent).toBe('Loading update status...');

    act(() => push(checking));
    expect(byTestId('update-body')?.textContent).toBe('Checking for updates...');
    await act(async () => snapshot.resolve(idle));
    expect(byTestId('update-body')?.textContent).toBe('Checking for updates...');

    act(() => push(upToDate));
    expect(byTestId('update-body')?.textContent).toBe('This is the newest version.');
    expect(byTestId('update-check-btn')).toHaveProperty('disabled', false);

    bridge.getState.mockResolvedValueOnce(upToDate);
    await render(<Wired />);
    expect(byTestId('update-body')?.textContent).toBe('This is the newest version.');
  });

  it('runs a rail-requested check from About and reports failure alongside the retained offer', async () => {
    vi.useFakeTimers();
    try {
      const offer = offered('0.2.0');
      const { bridge } = stubBridge(offer);
      const check = deferred<UpdateCheckReply>();
      bridge.check.mockReturnValueOnce(check.promise);
      const Wired = () => <UpdateSettings controller={useAppUpdate()} />;

      requestUpdateCheck();
      await render(<Wired />);
      expect(bridge.check).toHaveBeenCalledExactlyOnceWith();
      expect(byTestId('update-check-status')?.dataset.phase).toBe('scanning');
      expect(byTestId('update-download-btn')).toHaveProperty('disabled', true);

      await act(async () => {
        check.resolve({ result: 'unreachable', state: offer });
        await vi.advanceTimersByTimeAsync(MIN_SCAN_MS);
      });
      expect(byTestId('update-check-outcome')?.dataset.outcome).toBe('unreachable');
      expect(byTestId('update-body')?.textContent).toContain('0.2.0 is available');
      expect(byTestId('update-download-btn')).toHaveProperty('disabled', false);

      await render(<Wired />);
      expect(byTestId('update-body')?.textContent).toContain('0.2.0 is available');
      expect(bridge.check).toHaveBeenCalledTimes(1);
    } finally {
      takeUpdateCheckRequest();
      vi.useRealTimers();
    }
  });

  it('lets the user retry a rejected state snapshot without starting a check', async () => {
    const { bridge } = stubBridge(offered('0.2.0'));
    bridge.getState.mockRejectedValueOnce(new Error('update IPC unavailable'));
    const logError = vi.spyOn(console, 'error').mockImplementation(() => {});
    const Wired = () => <UpdateSettings controller={useAppUpdate()} />;

    try {
      await render(<Wired />);
      expect(byTestId('update-body')?.textContent).toBe("Couldn't load update status.");
      expect(logError).toHaveBeenCalledWith('Could not read update status', expect.any(Error));
      await act(async () => byTestId('update-retry-status-btn')?.click());
      expect(byTestId('update-body')?.textContent).toContain('0.2.0 is available');
      expect(bridge.check).not.toHaveBeenCalled();
    } finally {
      logError.mockRestore();
    }
  });

  it.each([
    ['unsupported', 'This build does not check for updates.'],
    ['downloading', 'Downloading version 0.2.0'],
    ['ready', 'Version 0.2.0 is downloaded'],
  ] as const)('opens About without checking in the %s state', async (status, body) => {
    const { bridge } = stubBridge(offered('0.2.0', { status }));
    const Wired = () => <UpdateSettings controller={useAppUpdate()} />;

    requestUpdateCheck();
    await render(<Wired />);

    expect(byTestId('update-body')?.textContent).toContain(body);
    expect(bridge.check).not.toHaveBeenCalled();
    expect(takeUpdateCheckRequest()).toBe(false);
  });

  it('surfaces a download that failed, then lets the user close it', async () => {
    const declined = offered('0.2.0', { dismissedVersion: '0.2.0' });
    const { bridge, push } = stubBridge(declined);
    const Wired = () => <AppUpdateNotice controller={useAppUpdate()} />;
    await render(<Wired />);
    expect(byTestId('update-notice')).toBeNull();

    // Both pushes land before React renders, as when a download fails straight away.
    act(() => {
      push(reduceUpdate(declined, { type: 'download-started' }));
      push(declined);
    });
    expect(byTestId('update-notice-error-text')).not.toBeNull();

    act(() => byTestId('update-notice-download-btn')?.click());
    expect(bridge.download).toHaveBeenCalledTimes(1);

    act(() => byTestId('update-notice-dismiss-btn')?.click());
    expect(bridge.dismiss).toHaveBeenCalledWith('0.2.0');
    expect(byTestId('update-notice')).toBeNull();
  });
});

describe('UpdateSettings', () => {
  // jsdom ships no matchMedia, and Joy's colour-scheme provider asks for one on mount.
  window.matchMedia ??= ((query: string) => ({
    matches: false,
    media: query,
    onchange: null,
    addListener: () => {},
    removeListener: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => false,
  })) as typeof window.matchMedia;

  const BUSY: UpdateBusyReport = { replying: 2, awaitingApproval: 0, background: 0 };
  const ready = reduceUpdate(
    reduceUpdate(reduceUpdate(initialUpdateState('0.1.10', true), { type: 'available', version: '0.2.0', at: 1 }), {
      type: 'download-started',
    }),
    { type: 'downloaded', version: '0.2.0' }
  );

  function controllerFor(extra: Partial<AppUpdateController> = {}): AppUpdateController {
    return {
      state: ready,
      blockedBy: null,
      downloadFailed: false,
      check: vi.fn(),
      download: vi.fn(),
      install: vi.fn(async () => false),
      dismissBlock: vi.fn(),
      dismiss: vi.fn(),
      ...extra,
    };
  }

  let root: Root | null = null;
  let host: HTMLElement | null = null;

  afterEach(() => {
    act(() => root?.unmount());
    host?.remove();
    root = null;
    host = null;
  });

  function mount(controller: AppUpdateController) {
    // The What's new section under the controls asks main for this launch's versions.
    (window as unknown as { b4m: unknown }).b4m = {
      shell: { openExternal: vi.fn() },
      whatsNew: {
        // Left pending: these tests are about the controls, and a late resolve would land outside act.
        getLaunchInfo: () => new Promise(() => {}),
        markSeen: async () => {},
      },
    };
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    act(() => {
      root?.render(
        <CssVarsProvider>
          <UpdateSettings controller={controller} />
        </CssVarsProvider>
      );
    });
  }

  const byTestId = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`);

  describe('UpdateSettings', () => {
    it("puts What's new under the controls, with the release link renamed into its header", () => {
      mount(controllerFor({ state: { ...ready, releaseUrl: RELEASE } }));

      const settings = byTestId('update-settings');
      const section = byTestId('whats-new-section');
      expect(settings?.contains(section)).toBe(true);
      expect(section?.contains(byTestId('update-release-notes-btn'))).toBe(true);
      expect(byTestId('update-release-notes-btn')?.textContent).toBe('View on GitHub');
      act(() => byTestId('update-release-notes-btn')?.click());
      expect(window.b4m.shell.openExternal).toHaveBeenCalledWith(RELEASE);
    });

    it('shows the running version and copies it', async () => {
      const writeText = vi.fn(async () => {});
      Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
      mount(controllerFor());

      expect(byTestId('update-current-version')?.textContent).toBe('0.1.10');
      await act(async () => byTestId('settings-about-copy-version-btn')?.click());
      expect(writeText).toHaveBeenCalledWith('0.1.10');
      expect(byTestId('settings-about-copy-version-btn-status')?.textContent).toBe('Copied');
    });

    it('restarts from a ready update', () => {
      const controller = controllerFor();
      mount(controller);

      act(() => byTestId('update-install-btn')?.click());
      expect(controller.install).toHaveBeenCalledWith(false);
      expect(byTestId('update-busy-alert')).toBeNull();
    });

    it('names the running work, then keeps working or restarts anyway', () => {
      const controller = controllerFor({ blockedBy: BUSY });
      mount(controller);

      expect(byTestId('update-install-btn')).toBeNull();
      expect(byTestId('update-busy-alert')?.textContent).toContain('2 sessions are still working.');
      act(() => byTestId('update-keep-btn')?.click());
      expect(controller.dismissBlock).toHaveBeenCalledTimes(1);
      act(() => byTestId('update-force-install-btn')?.click());
      expect(controller.install).toHaveBeenCalledWith(true);
    });
  });
});
