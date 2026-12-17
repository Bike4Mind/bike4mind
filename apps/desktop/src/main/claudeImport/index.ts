import { BrowserWindow, dialog, type IpcMain, type WebContents } from 'electron';
import { IPC_CHANNELS } from '@shared/ipc';
import { ClaudeImportService, type ClaudeImportServiceDeps } from './ClaudeImportService';
import { WebPartsResolver, type WebPartsDeps } from './webParts';
import { isGeneratedKey } from './webReplyParts';

type PickerDeps = Omit<ClaudeImportServiceDeps, 'pickPath'>;

/**
 * Settings' "Import from Claude" channels. None takes a path: every folder and file the importer
 * reads is either its configured default or one the user picked in a native dialog here.
 */
export function registerClaudeImport(ipcMain: Pick<IpcMain, 'handle'>, deps: PickerDeps): ClaudeImportService {
  let sender: WebContents | null = null;
  const pickPath: ClaudeImportServiceDeps['pickPath'] = async (kind, defaultPath) => {
    const window = sender ? BrowserWindow.fromWebContents(sender) : null;
    const options: Electron.OpenDialogOptions =
      kind === 'folder'
        ? { properties: ['openDirectory'], defaultPath }
        : {
            properties: ['openFile'],
            defaultPath,
            filters: [{ name: 'Claude export', extensions: ['zip', 'json'] }],
          };
    const picked = await (window ? dialog.showOpenDialog(window, options) : dialog.showOpenDialog(options));
    const path = picked.canceled ? null : (picked.filePaths[0] ?? null);
    if (path && kind === 'export' && !/(\.zip|(^|[\\/])conversations\.json)$/i.test(path)) return null;
    return path;
  };
  const service = new ClaudeImportService({ ...deps, pickPath });
  const withSender =
    <A extends unknown[], R>(run: (...args: A) => R) =>
    (event: { sender: WebContents }, ...args: A): R => {
      sender = event.sender;
      return run(...args);
    };

  ipcMain.handle(IPC_CHANNELS.claudeImportGetState, () => service.state());
  ipcMain.handle(IPC_CHANNELS.claudeImportSetCodeSettings, (_event, patch: unknown) => service.setCodeSettings(patch));
  ipcMain.handle(
    IPC_CHANNELS.claudeImportPickCodeFolder,
    withSender((reset: unknown) => service.pickCodeFolder(reset === true))
  );
  ipcMain.handle(IPC_CHANNELS.claudeImportSyncCode, async () => {
    await service.syncCode();
    return service.state();
  });
  ipcMain.handle(
    IPC_CHANNELS.claudeImportChatExport,
    withSender(() => service.importChatExport())
  );
  ipcMain.handle(
    IPC_CHANNELS.claudeImportSetWatchFolder,
    withSender((clear: unknown) => service.setChatWatchFolder(clear === true))
  );
  ipcMain.handle(IPC_CHANNELS.claudeImportSetWebSettings, (_event, patch: unknown) => service.setWebSettings(patch));
  ipcMain.handle(IPC_CHANNELS.claudeImportSyncWeb, async () => {
    // Sync now is the user asking for everything to be right, so it reconciles with a full list.
    await service.syncWeb({ reconcile: true });
    return service.state();
  });
  ipcMain.handle(IPC_CHANNELS.claudeImportDismissHint, (_event, id: unknown) => service.dismissHint(id));
  ipcMain.handle(IPC_CHANNELS.claudeImportRemove, (_event, kind: unknown) => service.removeImported(kind));
  ipcMain.handle(IPC_CHANNELS.claudeImportWatchWebChat, (_event, sessionId: unknown) =>
    service.watchWebChat(typeof sessionId === 'string' && sessionId ? sessionId : null)
  );
  return service;
}

/** Session and message ids: the store's own id alphabet plus the imported-id prefixes. */
const WEB_PART_ID = /^[A-Za-z0-9_.:-]{1,256}$/;

function webPartArg(value: unknown): string | null {
  return typeof value === 'string' && WEB_PART_ID.test(value) ? value : null;
}

/** The thread's channels for the files and media of mirrored web chats; see webParts.ts. */
export function registerWebParts(ipcMain: Pick<IpcMain, 'handle'>, deps: WebPartsDeps): WebPartsResolver {
  const resolver = new WebPartsResolver(deps);
  ipcMain.handle(
    IPC_CHANNELS.claudeImportResolveWebParts,
    (_event, sessionId: unknown, messageId: unknown, retry: unknown) => {
      const session = webPartArg(sessionId);
      const message = webPartArg(messageId);
      if (!session || !message) return { web: null, failed: [], offline: false };
      return resolver.resolve(session, message, { retry: retry === true });
    }
  );
  ipcMain.handle(
    IPC_CHANNELS.claudeImportOpenWebPart,
    (_event, sessionId: unknown, messageId: unknown, ref: unknown) => {
      const session = webPartArg(sessionId);
      const message = webPartArg(messageId);
      // A file id or a generated key; every file id is also a valid key.
      const part = isGeneratedKey(ref) ? ref : null;
      return session && message && part ? resolver.open(session, message, part) : false;
    }
  );
  return resolver;
}
