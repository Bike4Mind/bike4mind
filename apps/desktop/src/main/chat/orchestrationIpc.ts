import type { IpcMain } from 'electron';
import { IPC_CHANNELS } from '@shared/ipc';
import { rolePolicySchema } from '@shared/orchestration';
import type { ChatService } from './ChatService';

export function registerOrchestrationIpc(
  ipc: Pick<IpcMain, 'handle'>,
  service: Pick<ChatService, 'getRolePolicy' | 'setRolePolicy'>
): void {
  ipc.handle(IPC_CHANNELS.chatGetRolePolicy, () => service.getRolePolicy());
  ipc.handle(IPC_CHANNELS.chatSetRolePolicy, (_event, value: unknown) =>
    service.setRolePolicy(rolePolicySchema.parse(value))
  );
}
