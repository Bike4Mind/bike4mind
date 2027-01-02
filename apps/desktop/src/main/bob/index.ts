import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { app, BrowserWindow, dialog, ipcMain, type WebContents } from 'electron';
import type { AuthState } from '@shared/auth';
import type { BobComparisonChangedEvent, BobRunChangedEvent } from '@shared/bob';
import { IPC_CHANNELS } from '@shared/ipc';
import { currentBillingPayer } from '../account/billingPayer';
import { onAuthStateChanged, type AuthService } from '../auth';
import { createCookieJar } from '../chat/browser/hardenedSession';
import { appWindows } from '../windows';
import { BobApiClient } from './BobApiClient';
import { BobComparisonPoller } from './BobComparisonPoller';
import { BOB_COOKIE_PARTITION, BobCookies } from './BobCookies';
import { BobRunPoller } from './BobRunPoller';
import { BobService, type BobChooseSaveFile } from './BobService';
import { BobSignedInCapture, openBobCapturePage } from './BobSignedInCapture';
import { BobSignedInConsent, type BobAskConsent } from './BobSignedInConsent';
import type { PermissionService } from '../chat/permissions/PermissionService';

/** The signed-in account on its server; a change of key is a sign-out or an account switch. */
export function bobScopeKeyOf(state: AuthState): string | null {
  if (state.status !== 'signed-in' || !state.user || state.busy === 'signing-out' || state.reauthRequired) return null;
  return `${state.environment.url}|${state.user.id}`;
}

function chooseSaveFileFor(sender: WebContents): BobChooseSaveFile {
  return async defaultName => {
    const options = {
      defaultPath: join(app.getPath('downloads'), defaultName),
      filters: [{ name: 'Markdown', extensions: ['md'] }],
    };
    const window = BrowserWindow.fromWebContents(sender);
    const picked = await (window ? dialog.showSaveDialog(window, options) : dialog.showSaveDialog(options));
    const filePath = picked.filePath;
    if (picked.canceled || !filePath) return null;
    return content => writeFile(filePath, content, 'utf8');
  };
}

const CONSENT_BUTTONS = ['Allow once', 'Always allow this site', 'Cancel'] as const;

function askConsentFor(sender: WebContents): BobAskConsent {
  return async (prompt, signal) => {
    if (signal?.aborted) return 'cancel';
    const options = {
      type: 'question' as const,
      buttons: [...CONSENT_BUTTONS],
      defaultId: 2,
      cancelId: 2,
      signal,
      message: prompt.message,
      detail: prompt.detail,
    };
    const window = BrowserWindow.fromWebContents(sender);
    const { response } = await (window ? dialog.showMessageBox(window, options) : dialog.showMessageBox(options));
    return response === 0 ? 'once' : response === 1 ? 'always' : 'cancel';
  };
}

function createSignedInScope() {
  // In-memory partitions are retired on sign-out or a switch of account or server.
  const partition = `${BOB_COOKIE_PARTITION}-${randomUUID()}`;
  const jar = createCookieJar(partition);
  const cookies = new BobCookies(jar);
  const capture = new BobSignedInCapture(landing =>
    openBobCapturePage(partition, { landing, usesImportedCookies: origin => jar.usesImportedCookies(origin) })
  );
  return { cookies, capture: capture.capture.bind(capture) };
}

/** Bob's IPC. Every call goes out from main over the session-bound client; no token crosses the bridge. */
export function registerBob(
  auth: AuthService,
  options: { permissions?: () => PermissionService | null } = {}
): BobService {
  const poller = new BobRunPoller({
    send: (event: BobRunChangedEvent) => {
      for (const window of appWindows()) window.webContents.send(IPC_CHANNELS.bobRunChanged, event);
    },
  });
  const comparisonPoller = new BobComparisonPoller({
    send: (event: BobComparisonChangedEvent) => {
      for (const window of appWindows()) window.webContents.send(IPC_CHANNELS.bobComparisonChanged, event);
    },
  });
  let scope = bobScopeKeyOf(auth.getState());
  let signedInScope = scope ? createSignedInScope() : null;
  const service = new BobService({
    client: () => {
      const api = auth.getSessionBoundApiClient();
      return api ? new BobApiClient(api) : null;
    },
    scopeKey: () => bobScopeKeyOf(auth.getState()),
    payer: currentBillingPayer,
    poller,
    comparisonPoller,
    reportSession: () => {
      const session = auth.getSessionBoundApiClient();
      if (!session) return null;
      return {
        client: new BobApiClient(session),
        webBase: auth.getState().environment.url,
        isCurrent: () => auth.getSessionBoundApiClient() === session,
      };
    },
    signedIn: {
      session: () => signedInScope,
      consent: new BobSignedInConsent({
        rules: async () => (await options.permissions?.()?.rulesFor({ project: null, workingDirectory: null })) ?? null,
        remember: async rules => {
          await options.permissions?.()?.rememberAllows(rules);
        },
      }),
    },
  });

  onAuthStateChanged(state => {
    const next = bobScopeKeyOf(state);
    if (next === scope) return;
    const previous = signedInScope;
    scope = next;
    signedInScope = next ? createSignedInScope() : null;
    service.scopeChanged(next === null ? 'signed-out' : 'account-switched');
    void previous?.cookies.retire().catch(() => console.warn('Could not clear a retired Bob browser session.'));
  });

  ipcMain.handle(IPC_CHANNELS.bobAvailability, () => service.availability());
  ipcMain.handle(IPC_CHANNELS.bobStart, async ({ sender }, raw: unknown) => {
    const lifetime = new AbortController();
    const cancel = () => lifetime.abort();
    sender.once('destroyed', cancel);
    try {
      return await service.start(raw, askConsentFor(sender), lifetime.signal);
    } finally {
      sender.removeListener('destroyed', cancel);
    }
  });
  ipcMain.handle(IPC_CHANNELS.bobRead, (_event, raw: unknown) => service.read(raw));
  ipcMain.handle(IPC_CHANNELS.bobQuota, (_event, raw: unknown) => service.quota(raw));
  ipcMain.handle(IPC_CHANNELS.bobScreenshot, (_event, raw: unknown) => service.screenshot(raw));
  ipcMain.handle(IPC_CHANNELS.bobReport, (_event, raw: unknown) => service.report(raw));
  ipcMain.handle(IPC_CHANNELS.bobRechecks, (_event, raw: unknown) => service.rechecks(raw));
  ipcMain.handle(IPC_CHANNELS.bobRecheck, (_event, raw: unknown) => service.recheck(raw));
  ipcMain.handle(IPC_CHANNELS.bobPublishReport, (_event, raw: unknown) => service.publishReport(raw));
  ipcMain.handle(IPC_CHANNELS.bobPublishComparison, (_event, raw: unknown) => service.publishComparison(raw));
  ipcMain.handle(IPC_CHANNELS.bobDownloadReport, (event, raw: unknown) =>
    service.downloadReport(raw, chooseSaveFileFor(event.sender))
  );
  ipcMain.handle(IPC_CHANNELS.bobWatch, (_event, raw: unknown) => service.watch(raw));
  ipcMain.handle(IPC_CHANNELS.bobUnwatch, (_event, raw: unknown) => service.unwatch(raw));
  ipcMain.handle(IPC_CHANNELS.bobPanels, () => service.panels());
  ipcMain.handle(IPC_CHANNELS.bobSavePanel, (_event, raw: unknown) => service.savePanel(raw));
  ipcMain.handle(IPC_CHANNELS.bobDeletePanel, (_event, raw: unknown) => service.deletePanel(raw));
  ipcMain.handle(IPC_CHANNELS.bobReaders, () => service.readers());
  ipcMain.handle(IPC_CHANNELS.bobSaveReader, (_event, raw: unknown) => service.saveReader(raw));
  ipcMain.handle(IPC_CHANNELS.bobDeleteReader, (_event, raw: unknown) => service.deleteReader(raw));
  ipcMain.handle(IPC_CHANNELS.bobClassify, (_event, raw: unknown) => service.classify(raw));
  ipcMain.handle(IPC_CHANNELS.bobCompareStart, (_event, raw: unknown) => service.compareStart(raw));
  ipcMain.handle(IPC_CHANNELS.bobCompareRead, (_event, raw: unknown) => service.compareRead(raw));
  ipcMain.handle(IPC_CHANNELS.bobCompareCandidates, (_event, raw: unknown) => service.compareCandidates(raw));
  ipcMain.handle(IPC_CHANNELS.bobCompareWatch, (_event, raw: unknown) => service.compareWatch(raw));
  ipcMain.handle(IPC_CHANNELS.bobCompareUnwatch, (_event, raw: unknown) => service.compareUnwatch(raw));
  ipcMain.handle(IPC_CHANNELS.bobHistory, (_event, raw: unknown) => service.history(raw));
  ipcMain.handle(IPC_CHANNELS.bobUpdateRun, (_event, raw: unknown) => service.updateRun(raw));
  ipcMain.handle(IPC_CHANNELS.bobDeleteRun, (_event, raw: unknown) => service.deleteRun(raw));
  const signedOut = { ok: false, kind: 'signed-out', error: 'Sign in to manage imported sites.' } as const;
  function updateCookies<T>(operation: (cookies: BobCookies) => T) {
    if (!signedInScope) return signedOut;
    service.cancelSignedInStarts();
    return operation(signedInScope.cookies);
  }
  ipcMain.handle(IPC_CHANNELS.bobCookiesState, () => signedInScope?.cookies.state() ?? signedOut);
  ipcMain.handle(IPC_CHANNELS.bobCookiesProfiles, () => signedInScope?.cookies.profiles() ?? signedOut);
  ipcMain.handle(
    IPC_CHANNELS.bobCookiesHosts,
    (_event, raw: unknown) => signedInScope?.cookies.hosts(raw) ?? signedOut
  );
  ipcMain.handle(IPC_CHANNELS.bobCookiesImport, (_event, raw: unknown) =>
    updateCookies(cookies => cookies.importSites(raw))
  );
  ipcMain.handle(IPC_CHANNELS.bobCookiesForget, (_event, raw: unknown) =>
    updateCookies(cookies => cookies.forget(raw))
  );
  ipcMain.handle(IPC_CHANNELS.bobCookiesClear, () => updateCookies(cookies => cookies.clear()));
  ipcMain.handle(
    IPC_CHANNELS.bobCookiesUsesImported,
    (_event, raw: unknown) => signedInScope?.cookies.usesImportedCookies(raw) ?? signedOut
  );
  return service;
}
