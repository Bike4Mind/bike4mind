import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, sep } from 'node:path';
import { app, ipcMain } from 'electron';
import type { ChatSessionSummary } from '@shared/chat';
import type { FleetState } from '@shared/fleet';
import { IPC_CHANNELS } from '@shared/ipc';
import { currentVersion } from '../appVersion';
import type { VaultFile } from '../auth/tokenVault';
import type { LocalSessions } from '../localHost/localSessions';
import { createMainLogger } from '../logger';
import { appWindows } from '../windows';
import { ActivityQueue } from './ActivityQueue';
import { ActivityRecorder } from './ActivityRecorder';
import { FleetClient } from './FleetClient';
import { readFleetConfig } from './FleetConfig';
import { FleetService } from './FleetService';
import { FleetSettingsStore } from './FleetSettingsStore';
import { createRepositoryResolver } from './repository';

/** How often the installer file is read again, so a rerun of the installer is picked up. */
const CONFIG_REFRESH_MS = 5 * 60_000;

/** Mode 0600 and write-then-rename, like the auth vault, so a crash cannot truncate it. */
function userDataFile(path: string): VaultFile {
  return {
    read: () => readFile(path, 'utf8').catch(() => null),
    write: async contents => {
      await mkdir(dirname(path), { recursive: true });
      const temporary = `${path}.tmp`;
      await writeFile(temporary, contents, { encoding: 'utf8', mode: 0o600 });
      await rename(temporary, path);
    },
  };
}

/** Fleet's installer writes this; see FleetConfig. A dev build may point elsewhere for testing. */
function configPath(): string {
  const override = process.env.B4M_FLEET_CONFIG;
  if (!app.isPackaged && override) return override;
  return join(homedir(), '.claude', 'fleet', 'bike4mind-desktop.json');
}

function tilde(path: string): string {
  const home = homedir();
  return path.startsWith(`${home}${sep}`) ? `~${path.slice(home.length)}` : path;
}

export interface RegisteredFleet {
  service: FleetService;
  dispose(): void;
}

type FleetSessions = Pick<LocalSessions, 'onStream' | 'onTurnJoinedLate' | 'cachedSummary' | 'listSessions'>;

/** The listed summary, or the list read again for a session first seen after the last listing. */
async function summaryOf(sessions: FleetSessions, sessionId: string): Promise<ChatSessionSummary | null> {
  const cached = sessions.cachedSummary(sessionId);
  if (cached) return cached;
  return (await sessions.listSessions()).find(summary => summary.id === sessionId) ?? null;
}

/**
 * Build the Fleet integration and expose it over IPC. Call after `whenReady`. Activity comes from
 * every session's stream events on this computer's host; recording is a no-op while sharing is off.
 */
export function registerFleet(sessions: FleetSessions): RegisteredFleet {
  const logger = createMainLogger(process.env.B4M_DESKTOP_VERBOSE === '1');
  const userData = app.getPath('userData');
  const path = configPath();
  const send = (state: FleetState) => {
    for (const window of appWindows()) window.webContents.send(IPC_CHANNELS.fleetStateChanged, state);
  };

  const service = new FleetService({
    settings: new FleetSettingsStore(userDataFile(join(userData, 'fleet-integration.json')), logger),
    queue: new ActivityQueue(userDataFile(join(userData, 'fleet-activity-queue.json')), Date.now, logger),
    client: new FleetClient(),
    readConfig: () => readFleetConfig(path),
    configPath: tilde(path),
    appVersion: currentVersion(),
    logger,
    onState: send,
  });

  const directoryFor = async (sessionId: string): Promise<string | null> => {
    const summary = await summaryOf(sessions, sessionId);
    return summary?.project?.workingDirectory ?? summary?.grantedDirectories?.[0] ?? null;
  };
  const modelOf = async (sessionId: string): Promise<string | null> =>
    (await summaryOf(sessions, sessionId))?.model ?? null;
  const repositoryAt = createRepositoryResolver();
  const recorder = new ActivityRecorder({
    enabled: () => service.recording(),
    record: events => void service.record(events),
    repositoryFor: async sessionId => {
      const directory = await directoryFor(sessionId);
      return directory ? repositoryAt(directory) : null;
    },
    modelFor: sessionId => modelOf(sessionId),
    recordingSince: Date.now(),
  });

  ipcMain.handle(IPC_CHANNELS.fleetGetState, () => service.getState());
  ipcMain.handle(IPC_CHANNELS.fleetRefresh, () => service.refresh());
  ipcMain.handle(IPC_CHANNELS.fleetSetConsent, (_event, consent: unknown) => service.setConsent(consent === true));
  ipcMain.handle(IPC_CHANNELS.fleetSendNow, () => service.sendNow());

  void service.initialize();
  const refresher = setInterval(() => void service.refresh(), CONFIG_REFRESH_MS);
  refresher.unref?.();

  const stopObserving = sessions.onStream(event => recorder.observe(event));
  // Its tool events still count; the reply itself has no `start` to time or price it from, so it
  // is left out rather than recorded with made-up figures.
  const stopLate = sessions.onTurnJoinedLate(sessionId =>
    logger.warn(`FLEET: followed a turn of ${sessionId} from part-way through; its reply is not recorded`)
  );

  return {
    service,
    dispose: () => {
      stopObserving();
      stopLate();
      clearInterval(refresher);
      service.dispose();
    },
  };
}
