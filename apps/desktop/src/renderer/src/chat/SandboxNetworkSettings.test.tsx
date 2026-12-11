// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SandboxNetworkSettings } from '@shared/chat';
import { SandboxNetworkControl } from './SandboxNetworkSettings';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const base: SandboxNetworkSettings = {
  enabled: false,
  explicit: false,
  defaults: ['github.com', '*.githubusercontent.com'],
  user: ['cdn.example.com'],
  projects: [],
};

describe('SandboxNetworkControl', () => {
  const chat = {
    getSandboxNetwork: vi.fn(),
    setSandboxNetwork: vi.fn(),
    addSandboxHost: vi.fn(),
    removeSandboxHost: vi.fn(),
    pickProjectDirectory: vi.fn(),
  };
  let container: HTMLElement;
  let root: Root;

  const byId = (id: string) => container.querySelector<HTMLElement>(`[data-testid="${id}"]`);
  const settle = () => act(async () => void (await new Promise(resolve => setTimeout(resolve, 0))));
  const click = (id: string) =>
    act(async () => {
      byId(id)?.click();
    });
  /** React tracks the input's value itself, so set it through the native setter. */
  const type = (id: string, value: string) =>
    act(async () => {
      const input = byId(id) as HTMLInputElement;
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(input, value);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });

  beforeEach(async () => {
    Object.values(chat).forEach(fn => fn.mockReset());
    chat.getSandboxNetwork.mockResolvedValue(base);
    Object.defineProperty(window, 'b4m', { value: { chat }, configurable: true });
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    await act(async () => root.render(createElement(SandboxNetworkControl)));
    await settle();
  });
  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  it('shows the defaults read-only and the user additions removable', async () => {
    expect(byId('sandbox-network-host-github.com')).not.toBeNull();
    expect(byId('sandbox-network-remove-github.com')).toBeNull();
    chat.removeSandboxHost.mockResolvedValue({ ...base, user: [] });
    await click('sandbox-network-remove-cdn.example.com');
    expect(chat.removeSandboxHost).toHaveBeenCalledWith('user', 'cdn.example.com');
    await settle();
    expect(byId('sandbox-network-host-cdn.example.com')).toBeNull();
  });

  it('adds a host and clears the field, or shows why a host is refused', async () => {
    chat.addSandboxHost.mockRejectedValueOnce(new Error('Enter only a host name.'));
    await type('sandbox-network-user-input', 'https://x.example');
    await click('sandbox-network-user-add');
    await settle();
    expect(byId('sandbox-network-error')?.textContent).toContain('Enter only a host name.');
    expect((byId('sandbox-network-user-input') as HTMLInputElement).value).toBe('https://x.example');

    chat.addSandboxHost.mockResolvedValueOnce({ ...base, user: ['cdn.example.com', 'x.example'] });
    await type('sandbox-network-user-input', 'x.example');
    await click('sandbox-network-user-add');
    await settle();
    expect(byId('sandbox-network-host-x.example')).not.toBeNull();
    expect((byId('sandbox-network-user-input') as HTMLInputElement).value).toBe('');
  });

  it('adds a project host for the chosen folder', async () => {
    chat.pickProjectDirectory.mockResolvedValue('/work/app');
    await click('sandbox-network-project-pick');
    await settle();
    chat.addSandboxHost.mockResolvedValue({ ...base, projects: [{ project: '/work/app', hosts: ['p.example'] }] });
    await type('sandbox-network-project-input', 'p.example');
    await click('sandbox-network-project-add');
    await settle();
    expect(chat.addSandboxHost).toHaveBeenCalledWith('project', 'p.example', '/work/app');
    expect(byId('sandbox-network-host-p.example')).not.toBeNull();
  });
});
