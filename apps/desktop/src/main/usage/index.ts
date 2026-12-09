import { ipcMain } from 'electron';
import { IPC_CHANNELS } from '@shared/ipc';
import type { UsageWindowId } from '@shared/usage';
import type { AuthService } from '../auth';
import type { LocalUsageReader } from '../localHost';
import { createMainLogger } from '../logger';
import { UsageService } from './UsageService';

const VERBOSE = process.env.B4M_DESKTOP_VERBOSE === '1';

/**
 * Build the usage service and expose its one read over IPC.
 *
 * In main for the same reason the balance is: these are authenticated reads, and the access
 * token never crosses the bridge.
 */
export function registerUsage(auth: AuthService): UsageService {
  const service = new UsageService({
    logger: createMainLogger(VERBOSE),
    getApiClient: () => auth.getApiClient(),
    getUserId: () => auth.getState().user?.id ?? null,
  });

  ipcMain.handle(IPC_CHANNELS.usageGetHistory, (_event, window: UsageWindowId, force?: boolean) =>
    service.history(window, force ?? false)
  );

  return service;
}

/** The renderer names the window, so it is checked before it reaches the host. */
function isUsageWindow(value: unknown): value is UsageWindowId {
  return value === 'last-24-hours' || value === 'last-30-days';
}

/** Self-hosted model usage as the local host counts it from the conversations it stores. */
export function registerLocalUsage(reader: Pick<LocalUsageReader, 'usage'>): void {
  ipcMain.handle(IPC_CHANNELS.usageGetLocal, async (_event, window: unknown, force?: unknown) => {
    if (!isUsageWindow(window)) return { ok: false, error: 'Unknown usage window.' };
    return reader.usage(window, force === true);
  });
}

export { UsageService } from './UsageService';
