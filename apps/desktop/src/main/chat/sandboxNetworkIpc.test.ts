import { describe, expect, it, vi } from 'vitest';
import { IPC_CHANNELS } from '@shared/ipc';
import type { SandboxNetworkStore } from './SandboxNetworkStore';
import { registerSandboxNetworkIpc } from './sandboxNetworkIpc';

function register() {
  const handlers = new Map<string, (event: unknown, ...args: unknown[]) => unknown>();
  const store = {
    settings: vi.fn(async () => ({})),
    setEnabled: vi.fn(async () => undefined),
    add: vi.fn(async () => ({})),
    remove: vi.fn(async () => ({})),
  };
  const sessions = {
    get: vi.fn(async () => ({
      id: 's1',
      project: { directory: '/work/project', workingDirectory: '/work/project-worktree' },
      messages: [
        { id: 'm1', role: 'assistant', content: '', toolCalls: [{ id: 'c1', refusedHosts: ['cdn.example.com'] }] },
      ],
    })),
  };
  registerSandboxNetworkIpc(
    { handle: (channel, handler) => void handlers.set(channel, handler as never) },
    store as unknown as SandboxNetworkStore,
    sessions as never
  );
  const call = (channel: string, ...args: unknown[]) => handlers.get(channel)?.({}, ...args);
  return { store, sessions, call };
}

describe('registerSandboxNetworkIpc', () => {
  it('adds to the user list without a project', async () => {
    const { store, call } = register();
    await call(IPC_CHANNELS.chatAddSandboxHost, 'user', 'example.com', '/ignored');
    expect(store.add).toHaveBeenCalledWith('user', 'example.com', undefined);
  });

  it('allows a refused host for the chat project from a tool row', async () => {
    const { store, sessions, call } = register();
    await call(IPC_CHANNELS.chatAllowRefusedHost, 's1', 'c1', 'cdn.example.com');
    expect(sessions.get).toHaveBeenCalledWith('s1');
    expect(store.add).toHaveBeenCalledWith('project', 'cdn.example.com', '/work/project');
  });

  it('refuses a host the call did not record as refused', async () => {
    const { store, call } = register();
    await expect(call(IPC_CHANNELS.chatAllowRefusedHost, 's1', 'c1', 'other.example.com')).rejects.toThrow();
    expect(store.add).not.toHaveBeenCalled();
  });

  it('requires an absolute project path for a project list', () => {
    const { store, call } = register();
    expect(() => call(IPC_CHANNELS.chatAddSandboxHost, 'project', 'example.com', 'relative')).toThrow('project');
    expect(() => call(IPC_CHANNELS.chatRemoveSandboxHost, 'project', 'example.com')).toThrow('project');
    expect(store.add).not.toHaveBeenCalled();
    expect(store.remove).not.toHaveBeenCalled();
  });

  it.each([[{}], [null], ['other']])('refuses the list %j', scope => {
    const { call } = register();
    expect(() => call(IPC_CHANNELS.chatAddSandboxHost, scope, 'example.com')).toThrow();
  });

  it('refuses a host that is not text', () => {
    const { call } = register();
    expect(() => call(IPC_CHANNELS.chatRemoveSandboxHost, 'user', 5)).toThrow();
  });

  it.each([['yes'], [1], [undefined]])('refuses %j as the preference', async given => {
    const { store, call } = register();
    await expect(Promise.resolve().then(() => call(IPC_CHANNELS.chatSetSandboxNetwork, given))).rejects.toThrow();
    expect(store.setEnabled).not.toHaveBeenCalled();
  });

  it.each([
    [true, true],
    [false, false],
    [null, null],
  ])('stores %j as %j', async (given, stored) => {
    const { store, call } = register();
    await call(IPC_CHANNELS.chatSetSandboxNetwork, given);
    expect(store.setEnabled).toHaveBeenCalledWith(stored);
  });
});
