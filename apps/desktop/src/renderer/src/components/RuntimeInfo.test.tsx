// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import Dropdown from '@mui/joy/Dropdown';
import Menu from '@mui/joy/Menu';
import MenuButton from '@mui/joy/MenuButton';
import { CssVarsProvider } from '@mui/joy/styles';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AppInfo } from '@shared/ipc';
import { RuntimeInfo } from './RuntimeInfo';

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

const info: AppInfo = {
  appVersion: '0.203.0-dev.gabc123def456.dirty',
  electronVersion: '44.0.0',
  nodeVersion: '24.0.0',
  chromeVersion: '140.0.0',
  homeDirectory: '/home/someone',
  buildChannel: 'stable',
  platform: 'darwin',
  arch: 'arm64',
  osVersion: '26.6',
};

let root: Root | undefined;
let host: HTMLElement | undefined;

async function renderWith(appInfo: AppInfo): Promise<void> {
  (window as unknown as { b4m: unknown }).b4m = { getAppInfo: vi.fn(async () => appInfo) };
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  await act(async () => {
    root?.render(
      <CssVarsProvider>
        <Dropdown open>
          <MenuButton>menu</MenuButton>
          <Menu>
            <RuntimeInfo onOpen={() => {}} />
          </Menu>
        </Dropdown>
      </CssVarsProvider>
    );
  });
}

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = undefined;
  host = undefined;
});

describe('RuntimeInfo', () => {
  it('shows the version and the basis when the run has one', async () => {
    await renderWith({ ...info, versionBasis: 'newest local tag desktop-v0.203.0 (2026-11-13)' });
    expect(document.querySelector('[data-testid="runtime-info-app-row"]')?.textContent).toContain(info.appVersion);
    expect(document.querySelector('[data-testid="runtime-info-version-basis-row"]')?.textContent).toContain(
      'newest local tag desktop-v0.203.0 (2026-11-13)'
    );
  });

  it('shows no basis row for a packaged build', async () => {
    await renderWith({ ...info, appVersion: '0.203.0' });
    expect(document.querySelector('[data-testid="runtime-info-app-row"]')?.textContent).toContain('0.203.0');
    expect(document.querySelector('[data-testid="runtime-info-version-basis-row"]')).toBeNull();
  });
});
