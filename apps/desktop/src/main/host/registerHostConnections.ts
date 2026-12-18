import { randomUUID } from 'node:crypto';
import { app, ipcMain, type WebContents } from 'electron';
import type { AuthState } from '@shared/auth';
import type { AttachmentUploadResult, ChatAttachmentInput } from '@shared/chat';
import type { HostBridgeResponse } from '@shared/hostBridge';
import type { HostEntry } from '@shared/hostConnection';
import { hostEntryServes } from '@shared/hostServes';
import { IPC_CHANNELS } from '@shared/ipc';
import { accountOf } from '../../host/auth/hostAccount';
import { createInProcessTransport, type HostServer, type HostServerLogger } from '../../host/server';
import type { ShrinkImage } from '../chat/attachments';
import { desktopScreen } from '../chat/screen/desktopScreen';
import { appWindows } from '../windows';
import { AttachmentUploader } from './AttachmentUploader';
import { screenCaptureHandlers } from './screenCaptureHandlers';
import {
  ConnectionManager,
  LOCAL_HOST_ID,
  type HostClientEndpoint,
  type HostConnector,
  type SystemSignals,
} from './ConnectionManager';

export type LocalHost = {
  /** This machine's host as composeHost built it, control included. */
  server: HostServer;
  logger: HostServerLogger;
};

export type HostConnectionsOptions = {
  auth: { getState(): AuthState };
  onAuthStateChanged(listener: (state: AuthState) => void): () => void;
  version: string;
  signals: SystemSignals;
  attachments: {
    /** Electron's image decoder, which only main has; see AttachmentUploader. */
    shrink: ShrinkImage;
    /** The native file picker, parented to the asking window; the paths it chose, or none. */
    pickFiles(sender: WebContents): Promise<string[]>;
  };
  /**
   * Serves the local host from the local daemon (main/host/local) instead of the in-process
   * server; omitted while the local daemon flag is off.
   */
  localConnector?: HostConnector;
};

const LOCAL_HOST_LABEL = 'This computer';

function endpointFor(contents: WebContents): HostClientEndpoint {
  return {
    id: contents.id,
    deliver: delivery => {
      if (!contents.isDestroyed()) contents.send(IPC_CHANNELS.hostNotification, delivery);
    },
    onClosed: listener => contents.once('destroyed', listener),
    isClosed: () => contents.isDestroyed(),
  };
}

function requireHostId(hostId: unknown): string {
  if (typeof hostId !== 'string') throw new Error(`Not a host id: ${String(hostId)}`);
  return hostId;
}

function broadcast(hosts: HostEntry[]): void {
  for (const window of appWindows()) {
    if (!window.webContents.isDestroyed()) window.webContents.send(IPC_CHANNELS.hostStateChanged, hosts);
  }
}

/**
 * Registers this machine's runtime as the local host, which goes through the same handshake as a
 * remote one, and serves the renderer's host bridge and host list. A change of Desktop's account
 * (sign-out, another account or another environment) reconnects every remote host so its account
 * is checked again; a local host shares Desktop's sign-in and is left alone.
 */
export function registerHostConnections(local: LocalHost, options: HostConnectionsOptions): ConnectionManager {
  const { server, logger } = local;
  const manager = new ConnectionManager({
    // A fresh id per launch: a host tells this run's connections from an earlier run's.
    client: { clientId: randomUUID(), clientName: 'Bike4Mind Desktop', clientVersion: options.version },
    account: {
      current: () => accountOf(options.auth.getState()),
      onChanged: listener => options.onAuthStateChanged(state => listener(accountOf(state))),
    },
    signals: options.signals,
    log: message => logger.warn(message),
  });
  manager.onStateChanged(broadcast);
  // Registered before any connection opens: a connection lists what is registered then.
  manager.clientRequests.register(
    'screenCapture',
    screenCaptureHandlers(desktopScreen(), undefined, message => logger.warn(message))
  );
  manager.register(
    LOCAL_HOST_ID,
    options.localConnector ?? {
      connect: async () =>
        createInProcessTransport(server, error =>
          logger.warn(
            `HOST: dropped a malformed notification: ${error instanceof Error ? error.message : String(error)}`
          )
        ),
    },
    { label: LOCAL_HOST_LABEL, kind: 'local' }
  );

  // Where the local host sends its next client request.
  app.on('browser-window-focus', (_event, window) => manager.windowFocused(window.webContents.id));
  ipcMain.handle(
    IPC_CHANNELS.hostRequest,
    (event, hostId: unknown, method: unknown, params: unknown): Promise<HostBridgeResponse> =>
      manager.request(endpointFor(event.sender), hostId, method, params)
  );
  registerAttachmentUploads(manager, options.attachments);
  ipcMain.handle(IPC_CHANNELS.hostList, () => manager.list());
  ipcMain.handle(IPC_CHANNELS.hostConnect, (_event, hostId: unknown) => manager.connect(requireHostId(hostId)));
  ipcMain.handle(IPC_CHANNELS.hostDisconnect, (_event, hostId: unknown) => manager.disconnect(requireHostId(hostId)));
  ipcMain.handle(IPC_CHANNELS.hostRemove, (_event, hostId: unknown) => manager.remove(requireHostId(hostId)));
  return manager;
}

const EMPTY_UPLOAD: AttachmentUploadResult = { attachments: [], rejected: [], failed: [] };

/**
 * The renderer's attachment uploads, which main sends for it so it never holds a picked file's
 * bytes, over the same per-window connection its host requests use. Progress goes back to the
 * asking window only.
 */
function registerAttachmentUploads(manager: ConnectionManager, deps: HostConnectionsOptions['attachments']): void {
  const uploader = new AttachmentUploader(deps.shrink);
  const watched = new Set<number>();

  const upload = (sender: WebContents, hostId: unknown, sessionId: unknown, batchId: unknown, inputs: unknown) => {
    if (typeof hostId !== 'string' || typeof sessionId !== 'string' || typeof batchId !== 'string') {
      throw new Error('An upload needs a host, a session and a batch id.');
    }
    const endpoint = endpointFor(sender);
    if (!watched.has(sender.id)) {
      watched.add(sender.id);
      sender.once('destroyed', () => {
        watched.delete(sender.id);
        uploader.cancelOwner(sender.id);
      });
    }
    return uploader.upload({
      owner: sender.id,
      hostId,
      batchId,
      sessionId,
      inputs: Array.isArray(inputs) ? inputs.filter(isAttachmentInput) : [],
      request: (method, params) => manager.request(endpoint, hostId, method, params),
      servesTruncatedUploads: hostEntryServes(hostId, 'attachment/uploadBeginTruncated', manager.list()),
      onProgress: progress => {
        if (!sender.isDestroyed()) sender.send(IPC_CHANNELS.chatAttachmentUploadProgress, progress);
      },
    });
  };

  ipcMain.handle(
    IPC_CHANNELS.chatAddAttachments,
    (event, hostId: unknown, sessionId: unknown, inputs: unknown, batchId: unknown): Promise<AttachmentUploadResult> =>
      upload(event.sender, hostId, sessionId, batchId, inputs)
  );
  // The picker is a native dialog, so it is always this machine's files, sent to whichever host
  // the session is on like any other.
  ipcMain.handle(
    IPC_CHANNELS.chatPickAttachments,
    async (event, hostId: unknown, sessionId: unknown, batchId: unknown): Promise<AttachmentUploadResult> => {
      const paths = await deps.pickFiles(event.sender);
      if (paths.length === 0) return EMPTY_UPLOAD;
      return upload(
        event.sender,
        hostId,
        sessionId,
        batchId,
        paths.map(path => ({ source: 'path', path }))
      );
    }
  );
  ipcMain.handle(IPC_CHANNELS.chatCancelAttachmentUpload, (event, batchId: unknown, fileIndex: unknown) => {
    if (typeof batchId !== 'string') return;
    uploader.cancel(event.sender.id, batchId, typeof fileIndex === 'number' ? fileIndex : undefined);
  });
}

function isAttachmentInput(value: unknown): value is ChatAttachmentInput {
  if (typeof value !== 'object' || value === null) return false;
  const input = value as Record<string, unknown>;
  if (input.source === 'path') return typeof input.path === 'string' && input.path.length > 0;
  return (
    input.source === 'bytes' &&
    typeof input.name === 'string' &&
    input.data instanceof Uint8Array &&
    (input.mediaType === undefined || typeof input.mediaType === 'string')
  );
}
