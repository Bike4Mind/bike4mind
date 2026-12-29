import { ipcMain, shell } from 'electron';
import { IPC_CHANNELS } from '@shared/ipc';
import { onAuthStateChanged, type AuthService } from '../auth';
import { bobScopeKeyOf } from '../bob';
import { createMainLogger } from '../logger';
import { appWindows } from '../windows';
import { SlackConnectorService } from './SlackConnectorService';

/** Registers the managed connectors after ready and returns their shutdown callback. */
export function registerConnectors(auth: AuthService): () => void {
  const slack = new SlackConnectorService({
    scopeKey: () => bobScopeKeyOf(auth.getState()),
    api: () => auth.getSessionBoundApiClient(),
    openExternal: url => shell.openExternal(url),
    onChanged: state => {
      for (const window of appWindows()) window.webContents.send(IPC_CHANNELS.slackConnectorChanged, state);
    },
    logger: createMainLogger(false),
  });
  const unsubscribe = onAuthStateChanged(() => slack.scopeChanged());

  ipcMain.handle(IPC_CHANNELS.slackConnectorGetState, () => slack.getState());
  ipcMain.handle(IPC_CHANNELS.slackConnectorRefresh, () => slack.refresh());
  ipcMain.handle(IPC_CHANNELS.slackConnectorConnect, () => slack.connect());
  ipcMain.handle(IPC_CHANNELS.slackConnectorReopen, () => slack.reopen());
  ipcMain.handle(IPC_CHANNELS.slackConnectorCancel, () => slack.cancel());
  ipcMain.handle(IPC_CHANNELS.slackConnectorDisconnect, () => slack.disconnect());
  ipcMain.handle(IPC_CHANNELS.slackConnectorRemoveLink, () => slack.removeLink());
  return () => {
    unsubscribe();
    slack.dispose();
  };
}
