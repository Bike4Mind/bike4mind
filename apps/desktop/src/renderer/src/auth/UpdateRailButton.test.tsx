// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { CssVarsProvider } from '@mui/joy/styles';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { initialUpdateState, reduceUpdate, type UpdateState, type UpdateStatus } from '@shared/update';
import type { AppUpdateController } from '../chat/useAppUpdate';
import { UpdateRailButton } from './UpdateRailButton';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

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

const offered = reduceUpdate(initialUpdateState('0.1.10', true), { type: 'available', version: '0.2.0', at: 1 });

function controllerWith(state: UpdateState, extra: Partial<AppUpdateController> = {}): AppUpdateController {
  return {
    state,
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

const inStatus = (status: UpdateStatus, extra: Partial<UpdateState> = {}): UpdateState => ({
  ...offered,
  status,
  ...extra,
});

let root: Root | null = null;
let host: HTMLElement | null = null;

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
});

function mount(controller: AppUpdateController) {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => {
    root?.render(
      <CssVarsProvider>
        <UpdateRailButton controller={controller} />
      </CssVarsProvider>
    );
  });
}

const button = () => document.querySelector<HTMLElement>('[data-testid="sidebar-update-btn"]');

describe('UpdateRailButton', () => {
  it('renders nothing when no update is on offer', () => {
    mount(controllerWith(initialUpdateState('0.1.10', true)));
    expect(button()).toBeNull();
  });

  it('renders nothing for a dismissed offer', () => {
    mount(controllerWith({ ...offered, dismissedVersion: '0.2.0' }));
    expect(button()).toBeNull();
  });

  it('offers the download, named for the version, and starts it on click', () => {
    const controller = controllerWith(offered);
    mount(controller);
    expect(button()?.getAttribute('aria-label')).toBe('Update to Bike4Mind 0.2.0');
    act(() => button()?.click());
    expect(controller.download).toHaveBeenCalledTimes(1);
  });

  it('shows determinate progress while downloading and ignores clicks', () => {
    const controller = controllerWith(inStatus('downloading', { percent: 40 }));
    mount(controller);
    expect(button()?.getAttribute('aria-label')).toBe('Downloading Bike4Mind 0.2.0, 40%');
    expect(button()?.getAttribute('aria-disabled')).toBe('true');
    expect(document.querySelector('[role="progressbar"]')?.getAttribute('aria-valuenow')).toBe('40');
    act(() => button()?.click());
    expect(controller.download).not.toHaveBeenCalled();
    expect(controller.install).not.toHaveBeenCalled();
  });

  it('restarts into a downloaded update on click', () => {
    const controller = controllerWith(inStatus('ready'));
    mount(controller);
    expect(button()?.getAttribute('aria-label')).toBe('Restart to update to Bike4Mind 0.2.0');
    act(() => button()?.click());
    expect(controller.install).toHaveBeenCalledWith(false);
  });

  it('asks before interrupting running work, and can force or keep working', () => {
    const controller = controllerWith(inStatus('ready'), {
      blockedBy: { replying: 1, awaitingApproval: 0, background: 0 },
    });
    mount(controller);
    expect(document.querySelector('[data-testid="update-busy-alert"]')).not.toBeNull();
    act(() => document.querySelector<HTMLElement>('[data-testid="update-force-install-btn"]')?.click());
    expect(controller.install).toHaveBeenCalledWith(true);
    act(() => document.querySelector<HTMLElement>('[data-testid="update-keep-btn"]')?.click());
    expect(controller.dismissBlock).toHaveBeenCalledTimes(1);
  });

  it('shows a danger state after a failed download, even for a dismissed version, and retries on click', () => {
    const controller = controllerWith({ ...offered, dismissedVersion: '0.2.0' }, { downloadFailed: true });
    mount(controller);
    expect(button()?.dataset.state).toBe('failed');
    expect(button()?.getAttribute('aria-label')).toContain('The download did not finish');
    act(() => button()?.click());
    expect(controller.download).toHaveBeenCalledTimes(1);
  });
});
