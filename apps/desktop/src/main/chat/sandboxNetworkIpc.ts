import { isAbsolute } from 'node:path';
import type { IpcMain } from 'electron';
import type { SandboxNetworkListScope } from '@shared/chat';
import { IPC_CHANNELS } from '@shared/ipc';
import type { ChatSession } from '@shared/chat';
import { allowRefusedHost } from './refusedHostAction';
import type { SandboxNetworkStore } from './SandboxNetworkStore';

function scopeOf(value: unknown): SandboxNetworkListScope {
  if (value === 'user' || value === 'project') return value;
  throw new Error('Unknown sandbox network list.');
}

function hostOf(value: unknown): string {
  if (typeof value === 'string') return value;
  throw new Error('Enter a host name.');
}

/** A project list is keyed by an absolute folder path; anything else is refused before it is stored. */
function projectOf(scope: SandboxNetworkListScope, value: unknown): string | undefined {
  if (scope === 'user') return undefined;
  if (typeof value === 'string' && isAbsolute(value)) return value;
  throw new Error('Choose a project folder.');
}

/**
 * The Settings section's channels and a tool row's "Allow <host> for this project". Only these main-process
 * handlers write the allowlist store; no tool, MCP server or model output reaches it.
 */
export function registerSandboxNetworkIpc(
  ipcMain: Pick<IpcMain, 'handle'>,
  store: SandboxNetworkStore,
  sessions: { get: (id: string) => Promise<ChatSession | null> }
): void {
  ipcMain.handle(IPC_CHANNELS.chatGetSandboxNetwork, () => store.settings());
  ipcMain.handle(IPC_CHANNELS.chatSetSandboxNetwork, async (_event, enabled: unknown) => {
    if (enabled !== null && typeof enabled !== 'boolean')
      throw new Error('Sandbox network must be on, off or default.');
    await store.setEnabled(enabled);
    return store.settings();
  });
  ipcMain.handle(IPC_CHANNELS.chatAddSandboxHost, (_event, scope: unknown, host: unknown, project: unknown) => {
    const list = scopeOf(scope);
    return store.add(list, hostOf(host), projectOf(list, project));
  });
  ipcMain.handle(IPC_CHANNELS.chatRemoveSandboxHost, (_event, scope: unknown, host: unknown, project: unknown) => {
    const list = scopeOf(scope);
    return store.remove(list, hostOf(host), projectOf(list, project));
  });
  ipcMain.handle(IPC_CHANNELS.chatAllowRefusedHost, (_event, sessionId: unknown, callId: unknown, host: unknown) =>
    allowRefusedHost(sessions, store, sessionId, callId, host)
  );
}
