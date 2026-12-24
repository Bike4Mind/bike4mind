import { join } from 'node:path';
import { app, BrowserWindow, dialog, net, shell, type IpcMain, type WebContents } from 'electron';
import { IPC_CHANNELS } from '@shared/ipc';
import {
  accountFileIdSchema,
  accountFileIdsSchema,
  accountFileRenameSchema,
  accountFileRevealPathSchema,
  accountFilesListRequestSchema,
  accountFileUploadIdSchema,
  accountFileUploadInputsSchema,
  type AccountFileUploadProgress,
} from '@shared/accountFiles';
import type { AuthService } from '../../auth/AuthService';
import type { SessionStore } from '../SessionStore';
import type { MediaStore } from '../media/MediaStore';
import { FilesService, type PickPath } from './FilesService';

function savePicker(sender: WebContents): PickPath {
  return async defaultName => {
    const window = BrowserWindow.fromWebContents(sender);
    const options = { defaultPath: join(app.getPath('downloads'), defaultName) };
    const picked = await (window ? dialog.showSaveDialog(window, options) : dialog.showSaveDialog(options));
    return picked.canceled || !picked.filePath ? null : picked.filePath;
  };
}

function folderPicker(sender: WebContents): PickPath {
  return async () => {
    const window = BrowserWindow.fromWebContents(sender);
    const options = {
      defaultPath: app.getPath('downloads'),
      properties: ['openDirectory', 'createDirectory'] as ('openDirectory' | 'createDirectory')[],
    };
    const picked = await (window ? dialog.showOpenDialog(window, options) : dialog.showOpenDialog(options));
    return picked.canceled ? null : (picked.filePaths[0] ?? null);
  };
}

/** The Files place's IPC: every renderer value is parsed here before FilesService sees it. */
export function registerFiles(deps: {
  ipc: IpcMain;
  userData: string;
  sessions: SessionStore;
  media: MediaStore;
  auth: AuthService;
  send(channel: string, payload: AccountFileUploadProgress): void;
}): FilesService {
  const { ipc, sessions, auth } = deps;
  const service = new FilesService({
    connection: () => {
      const scope = sessions.scopeKey();
      const api = auth.getSessionBoundApiClient();
      return scope && api ? { scope, axios: api.getAxiosInstance() } : null;
    },
    media: deps.media,
    openDirectory: join(deps.userData, 'files-open'),
    fetch: (url, init) => net.fetch(url, init),
    openPath: path => shell.openPath(path),
    showInFolder: path => shell.showItemInFolder(path),
    emitProgress: progress => deps.send(IPC_CHANNELS.accountFilesUploadProgress, progress),
  });
  ipc.handle(IPC_CHANNELS.accountFilesList, (_event, raw: unknown) =>
    service.list(accountFilesListRequestSchema.parse(raw))
  );
  ipc.handle(IPC_CHANNELS.accountFilesGet, (_event, raw: unknown) => service.get(accountFileIdSchema.parse(raw)));
  ipc.handle(IPC_CHANNELS.accountFilesPreview, (_event, raw: unknown) =>
    service.preview(accountFileIdSchema.parse(raw))
  );
  ipc.handle(IPC_CHANNELS.accountFilesRename, (_event, raw: unknown) =>
    service.rename(accountFileRenameSchema.parse(raw))
  );
  ipc.handle(IPC_CHANNELS.accountFilesDelete, (_event, raw: unknown) => service.delete(accountFileIdSchema.parse(raw)));
  ipc.handle(IPC_CHANNELS.accountFilesBulkDelete, (_event, raw: unknown) =>
    service.bulkDelete(accountFileIdsSchema.parse(raw))
  );
  ipc.handle(IPC_CHANNELS.accountFilesDownload, (event, raw: unknown) =>
    service.download(accountFileIdSchema.parse(raw), savePicker(event.sender))
  );
  ipc.handle(IPC_CHANNELS.accountFilesDownloadMany, (event, raw: unknown) =>
    service.downloadMany(accountFileIdsSchema.parse(raw), folderPicker(event.sender))
  );
  ipc.handle(IPC_CHANNELS.accountFilesReveal, (_event, raw: unknown) =>
    service.reveal(accountFileRevealPathSchema.parse(raw))
  );
  ipc.handle(IPC_CHANNELS.accountFilesOpen, (_event, raw: unknown) => service.open(accountFileIdSchema.parse(raw)));
  ipc.handle(IPC_CHANNELS.accountFilesUpload, (_event, raw: unknown) =>
    service.upload(accountFileUploadInputsSchema.parse(raw))
  );
  ipc.handle(IPC_CHANNELS.accountFilesCancelUpload, (_event, raw: unknown) =>
    service.cancelUpload(accountFileUploadIdSchema.parse(raw))
  );
  return service;
}
