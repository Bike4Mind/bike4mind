import { describe, expect, it, vi } from 'vitest';
import { IPC_CHANNELS } from '@shared/ipc';
import type { ShellSandboxPreference } from './ShellSandboxPreference';
import { registerShellSandboxIpc } from './shellSandboxIpc';

describe('registerShellSandboxIpc', () => {
  function register() {
    const handlers = new Map<string, (event: unknown, ...args: unknown[]) => unknown>();
    const record = vi.fn(async (next: unknown) => ({
      enabled: next === true,
      explicit: next !== null,
      available: true,
    }));
    const setting = vi.fn(async () => ({ enabled: false, explicit: false, available: true }));
    registerShellSandboxIpc({ handle: (channel, handler) => void handlers.set(channel, handler as never) }, {
      record,
      setting,
    } as unknown as ShellSandboxPreference);
    return { handlers, record, setting };
  }

  it('reads the setting', async () => {
    const { handlers, setting } = register();
    await handlers.get(IPC_CHANNELS.chatGetShellSandbox)?.({});
    expect(setting).toHaveBeenCalledOnce();
  });

  it.each([[null], [true], [false]])('passes %s to the preference unchanged', async choice => {
    const { handlers, record } = register();
    await handlers.get(IPC_CHANNELS.chatSetShellSandbox)?.({}, choice);
    expect(record).toHaveBeenCalledWith(choice);
  });
});
