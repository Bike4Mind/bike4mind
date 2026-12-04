// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { CssVarsProvider } from '@mui/joy/styles';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { desktopTheme } from '../theme';
import { McpServersSettings } from './McpServersSettings';
import type { McpServersController } from './useMcpServers';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let host: HTMLDivElement | null = null;

beforeEach(() => {
  // jsdom has no matchMedia; CssVarsProvider reads the system color scheme through it.
  vi.stubGlobal('matchMedia', (media: string) => ({
    matches: false,
    media,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
  }));
});

afterEach(() => {
  act(() => root?.unmount());
  vi.unstubAllGlobals();
  host?.remove();
  root = null;
  host = null;
});

function render(servers: McpServersController['servers'] = []): HTMLDivElement {
  const controller: McpServersController = {
    servers,
    secretsPersisted: true,
    loading: false,
    add: vi.fn(async () => null),
    update: vi.fn(async () => null),
    remove: vi.fn(async () => {}),
    setEnabled: vi.fn(async () => {}),
    reconnect: vi.fn(async () => {}),
  };
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  act(() =>
    root?.render(
      <CssVarsProvider theme={desktopTheme}>
        <McpServersSettings controller={controller} />
      </CssVarsProvider>
    )
  );
  return host;
}

describe('McpServersSettings', () => {
  it('marks the panel no-drive, so an agent driving this app cannot add or start a server program', () => {
    const container = render();
    act(() => (container.querySelector('[data-testid="mcp-settings-add-btn"]') as HTMLElement).click());
    const save = container.querySelector('[data-testid="mcp-form-save-btn"]');
    expect(save?.closest('[data-agent-no-drive]')?.getAttribute('data-agent-no-drive')).toBe('the MCP server settings');
  });
});

describe('McpServersSettings server rows', () => {
  it('marks the enable switch and the reconnect button no-drive, so an agent cannot start a configured program', () => {
    const container = render([
      {
        id: 'server-1',
        name: 'Files',
        transport: 'stdio',
        enabled: true,
        status: 'connected',
        command: 'node',
        args: ['server.js'],
        envKeys: [],
        headerKeys: [],
        tools: [],
      },
    ]);
    const marker = (testId: string) =>
      container
        .querySelector(`[data-testid="${testId}"]`)
        ?.closest('[data-agent-no-drive]')
        ?.getAttribute('data-agent-no-drive');
    expect(marker('mcp-server-enable-switch')).toBe('the MCP server settings');
    act(() => (container.querySelector('[data-testid="mcp-server-expand-btn"]') as HTMLElement).click());
    expect(marker('mcp-server-reconnect-btn')).toBe('the MCP server settings');
  });
});
