import { appIdFromUrl, type AppId } from '@bike4mind/common';

/** The parts of an IPC event the caller is resolved from. An `IpcMainInvokeEvent` satisfies it. */
export type IpcCallerEvent = {
  readonly sender: { readonly id: number };
  readonly senderFrame: { readonly url: string; readonly parent: unknown } | null;
};

/**
 * Which app each installed-app window's webContents belongs to. Filled when the window host
 * creates the window, emptied on its `closed`; a webContents id is never reused while mapped.
 *
 * This is the ONLY source of an app's identity in main. Nothing a page sends (a message field,
 * a claimed id) is consulted: resolveCaller takes the event, not the message.
 */
export class AppIdentityRegistry {
  private readonly apps = new Map<number, AppId>();

  register(webContentsId: number, appId: AppId): void {
    this.apps.set(webContentsId, appId);
  }

  forget(webContentsId: number): void {
    this.apps.delete(webContentsId);
  }

  appOf(webContentsId: number): AppId | null {
    return this.apps.get(webContentsId) ?? null;
  }

  isAppWebContents(webContentsId: number): boolean {
    return this.apps.has(webContentsId);
  }

  /**
   * The app an IPC call comes from, or null to reject it: the sender must be a mapped app
   * window, the call must come from its main frame (a subframe is not the app), and that frame
   * must be showing the app's own origin, derived from protocol and host, never `URL.origin`.
   */
  resolveCaller(event: IpcCallerEvent): AppId | null {
    const appId = this.apps.get(event.sender.id);
    if (appId === undefined) return null;
    const frame = event.senderFrame;
    if (frame === null || frame.parent !== null) return null;
    return appIdFromUrl(frame.url) === appId ? appId : null;
  }
}
