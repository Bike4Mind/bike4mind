import type { IpcMain } from 'electron';
import { IPC_CHANNELS } from '@shared/ipc';
import type { ShellSandboxPreference } from './ShellSandboxPreference';

/** The Settings control's two channels. `null` clears the choice; anything else but `true` is saved as off. */
export function registerShellSandboxIpc(ipcMain: Pick<IpcMain, 'handle'>, preference: ShellSandboxPreference): void {
  ipcMain.handle(IPC_CHANNELS.chatGetShellSandbox, () => preference.setting());
  ipcMain.handle(IPC_CHANNELS.chatSetShellSandbox, (_event, enabled: unknown) => preference.record(enabled));
}
