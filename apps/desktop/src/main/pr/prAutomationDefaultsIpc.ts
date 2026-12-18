import type { IpcMain } from 'electron';
import { IPC_CHANNELS } from '@shared/ipc';
import { isPrDefaultKey } from '@shared/prAutomationDefaults';
import type { PrAutomationDefaultsPreference } from './PrAutomationDefaultsPreference';

/** Nothing to hand to the PR monitor: it reads the defaults at each new bind, and bound PRs keep theirs. */
export function registerPrAutomationDefaultsIpc(
  ipc: Pick<IpcMain, 'handle'>,
  preference: Pick<PrAutomationDefaultsPreference, 'read' | 'record'>
): void {
  ipc.handle(IPC_CHANNELS.prGetAutomationDefaults, () => preference.read());
  ipc.handle(IPC_CHANNELS.prSetAutomationDefault, async (_event, option: unknown, enabled: unknown) => {
    if (!isPrDefaultKey(option)) throw new Error('Unknown option.');
    return preference.record(option, enabled === true);
  });
}
