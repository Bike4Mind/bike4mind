import { contextBridge, ipcRenderer } from 'electron';
import type { AppBridgeRequest, AppBridgeResponse } from '@bike4mind/common';

/**
 * The preload of every installed-app window (main/apps/windowHost.ts): the page's whole reach
 * into the host is `window.b4m.request`, which carries one bridge envelope to main and returns
 * its reply. Main validates the envelope and decides which app is calling from the sending
 * frame; nothing here adds identity or filters anything, so there is nothing here to trust.
 *
 * A second rollup entry, and sandboxed, so it imports nothing at runtime but electron (a
 * sandboxed preload cannot load a shared chunk); bridges.test.ts holds the channel equal to
 * IPC_CHANNELS.
 */
export const INSTALLED_APP_CHANNELS = {
  installedAppBridgeRequest: 'installed-app:bridge-request',
} as const;

export type InstalledAppPageApi = {
  request(envelope: AppBridgeRequest): Promise<AppBridgeResponse>;
};

const api: InstalledAppPageApi = Object.freeze({
  request: (envelope: AppBridgeRequest) =>
    ipcRenderer.invoke(INSTALLED_APP_CHANNELS.installedAppBridgeRequest, envelope),
});

contextBridge.exposeInMainWorld('b4m', api);
