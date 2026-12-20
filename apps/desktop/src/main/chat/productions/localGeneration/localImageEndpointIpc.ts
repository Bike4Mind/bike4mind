import type { IpcMain } from 'electron';
import { IPC_CHANNELS } from '@shared/ipc';
import type { LocalImageEndpointResult } from '@shared/localImageEndpoint';
import type { LocalImageEndpointPreference } from './LocalImageEndpointPreference';

export function registerLocalImageEndpointIpc(
  ipc: Pick<IpcMain, 'handle'>,
  preference: Pick<LocalImageEndpointPreference, 'read' | 'record'>
): void {
  ipc.handle(IPC_CHANNELS.chatGetLocalImageEndpoint, () => preference.read());
  ipc.handle(
    IPC_CHANNELS.chatSetLocalImageEndpoint,
    async (_event, next: unknown): Promise<LocalImageEndpointResult> => {
      try {
        return { endpoint: await preference.record(next) };
      } catch (error) {
        return { endpoint: await preference.read(), error: error instanceof Error ? error.message : String(error) };
      }
    }
  );
}
