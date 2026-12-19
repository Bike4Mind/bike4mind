import { ipcMain } from 'electron';
import type { AuthState } from '@shared/auth';
import type { BobRunChangedEvent } from '@shared/bob';
import { IPC_CHANNELS } from '@shared/ipc';
import { currentBillingPayer } from '../account/billingPayer';
import { onAuthStateChanged, type AuthService } from '../auth';
import { appWindows } from '../windows';
import { BobApiClient } from './BobApiClient';
import { BobRunPoller } from './BobRunPoller';
import { BobService } from './BobService';

/** The signed-in account on its server; a change of key is a sign-out or an account switch. */
export function bobScopeKeyOf(state: AuthState): string | null {
  if (state.status !== 'signed-in' || !state.user || state.busy === 'signing-out' || state.reauthRequired) return null;
  return `${state.environment.url}|${state.user.id}`;
}

/** Bob's IPC. Every call goes out from main over the session-bound client; no token crosses the bridge. */
export function registerBob(auth: AuthService): BobService {
  const poller = new BobRunPoller({
    send: (event: BobRunChangedEvent) => {
      for (const window of appWindows()) window.webContents.send(IPC_CHANNELS.bobRunChanged, event);
    },
  });
  const service = new BobService({
    client: () => {
      const api = auth.getSessionBoundApiClient();
      return api ? new BobApiClient(api) : null;
    },
    scopeKey: () => bobScopeKeyOf(auth.getState()),
    payer: currentBillingPayer,
    poller,
  });

  let scope = bobScopeKeyOf(auth.getState());
  onAuthStateChanged(state => {
    const next = bobScopeKeyOf(state);
    if (next === scope) return;
    scope = next;
    service.scopeChanged(next === null ? 'signed-out' : 'account-switched');
  });

  ipcMain.handle(IPC_CHANNELS.bobAvailability, () => service.availability());
  ipcMain.handle(IPC_CHANNELS.bobStart, (_event, raw: unknown) => service.start(raw));
  ipcMain.handle(IPC_CHANNELS.bobRead, (_event, raw: unknown) => service.read(raw));
  ipcMain.handle(IPC_CHANNELS.bobQuota, (_event, raw: unknown) => service.quota(raw));
  ipcMain.handle(IPC_CHANNELS.bobScreenshot, (_event, raw: unknown) => service.screenshot(raw));
  ipcMain.handle(IPC_CHANNELS.bobReport, (_event, raw: unknown) => service.report(raw));
  ipcMain.handle(IPC_CHANNELS.bobRechecks, (_event, raw: unknown) => service.rechecks(raw));
  ipcMain.handle(IPC_CHANNELS.bobRecheck, (_event, raw: unknown) => service.recheck(raw));
  ipcMain.handle(IPC_CHANNELS.bobWatch, (_event, raw: unknown) => service.watch(raw));
  ipcMain.handle(IPC_CHANNELS.bobUnwatch, (_event, raw: unknown) => service.unwatch(raw));
  ipcMain.handle(IPC_CHANNELS.bobPanels, () => service.panels());
  ipcMain.handle(IPC_CHANNELS.bobSavePanel, (_event, raw: unknown) => service.savePanel(raw));
  ipcMain.handle(IPC_CHANNELS.bobDeletePanel, (_event, raw: unknown) => service.deletePanel(raw));
  ipcMain.handle(IPC_CHANNELS.bobReaders, () => service.readers());
  ipcMain.handle(IPC_CHANNELS.bobSaveReader, (_event, raw: unknown) => service.saveReader(raw));
  ipcMain.handle(IPC_CHANNELS.bobDeleteReader, (_event, raw: unknown) => service.deleteReader(raw));
  ipcMain.handle(IPC_CHANNELS.bobClassify, (_event, raw: unknown) => service.classify(raw));
  ipcMain.handle(IPC_CHANNELS.bobHistory, (_event, raw: unknown) => service.history(raw));
  ipcMain.handle(IPC_CHANNELS.bobUpdateRun, (_event, raw: unknown) => service.updateRun(raw));
  ipcMain.handle(IPC_CHANNELS.bobDeleteRun, (_event, raw: unknown) => service.deleteRun(raw));
  return service;
}
