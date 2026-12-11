import { ipcMain } from 'electron';
import { IPC_CHANNELS } from '@shared/ipc';
import { isCoreNewer, type WhatsNewLaunchInfo } from '@shared/whatsNewNotes';
import type { WhatsNewMemory } from './WhatsNewPreference';

export interface WhatsNewDeps {
  memory: WhatsNewMemory;
  currentVersion: string;
  log: (message: string) => void;
}

/**
 * Read the previous launch's version, then record this one as last run, and serve both over IPC.
 *
 * The previous version is captured before the write, so every window this run opens sees the same
 * one. A version marked seen updates the served info at once, so a card remounted later in this
 * run does not come back. A failed read or write is logged and treated as a first launch: the
 * worst outcome is a missed after-update card, never one that cannot be dismissed.
 */
export function registerWhatsNew({ memory, currentVersion, log }: WhatsNewDeps): Promise<WhatsNewLaunchInfo> {
  let launch = (async (): Promise<WhatsNewLaunchInfo> => {
    try {
      const record = await memory.read();
      return { currentVersion, previousVersion: record.lastRunVersion, seenVersion: record.seenVersion };
    } catch (error) {
      log(`[whats-new] could not read the last-run version: ${String(error)}`);
      return { currentVersion, previousVersion: null, seenVersion: null };
    }
  })();
  const initial = launch;

  void launch.then(() =>
    memory
      .recordLastRun(currentVersion)
      .catch((error: unknown) => log(`[whats-new] could not record the last-run version: ${String(error)}`))
  );

  ipcMain.handle(IPC_CHANNELS.whatsNewGetLaunchInfo, () => launch);
  ipcMain.handle(IPC_CHANNELS.whatsNewMarkSeen, async (_event, version: unknown) => {
    if (typeof version !== 'string' || !version.trim()) return;
    const seen = version.trim();
    launch = launch.then(info =>
      info.seenVersion !== null && !isCoreNewer(seen, info.seenVersion) ? info : { ...info, seenVersion: seen }
    );
    await memory.recordSeen(seen);
  });

  return initial;
}
