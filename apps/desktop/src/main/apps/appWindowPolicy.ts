import type { BrowserWindow } from 'electron';
import { APP_WEBRTC_IP_HANDLING_POLICY } from './appSessionPolicy';
import type { AppWindowLoad, AppWindowPort } from './windowHost';

type PolicyWebContents = Pick<
  BrowserWindow['webContents'],
  'id' | 'on' | 'setWindowOpenHandler' | 'setWebRTCIPHandlingPolicy' | 'getURL'
>;

/** The parts of a BrowserWindow the policy uses; tests pass a recording fake. */
export type AppPolicyWindow = Pick<
  BrowserWindow,
  'on' | 'setTitle' | 'loadURL' | 'isMinimized' | 'restore' | 'show' | 'focus' | 'isDestroyed' | 'destroy'
> & { readonly webContents: PolicyWebContents };

/**
 * Put an installed-app window under its policy and expose it as the host's port. What is fixed
 * for every app window is set here at once; what the host decides per app (where it may
 * navigate, its title) is set through the port.
 */
export function appWindowPort(window: AppPolicyWindow): AppWindowPort {
  const contents = window.webContents;
  contents.setWebRTCIPHandlingPolicy(APP_WEBRTC_IP_HANDLING_POLICY);
  contents.on('select-bluetooth-device', (event, _devices, callback) => {
    event.preventDefault();
    callback('');
  });
  contents.on('will-attach-webview', event => event.preventDefault());
  // A beforeunload handler cannot keep an app window open, whoever closes it.
  contents.on('will-prevent-unload', event => event.preventDefault());

  return {
    webContentsId: contents.id,
    denyWindowOpen: () => contents.setWindowOpenHandler(() => ({ action: 'deny' })),
    guardNavigation: allow => {
      const guard = (details: { url: string; preventDefault(): void }) => {
        if (!allow(details.url)) details.preventDefault();
      };
      contents.on('will-navigate', guard);
      contents.on('will-redirect', guard);
      contents.on('will-frame-navigate', guard);
    },
    lockTitle: title => {
      window.on('page-title-updated', event => event.preventDefault());
      window.setTitle(title);
    },
    loadURL: async (url): Promise<AppWindowLoad> => {
      try {
        await window.loadURL(url);
        return { status: 'loaded' };
      } catch (error) {
        if (!isAbortedLoad(error) || window.isDestroyed()) throw error;
        return { status: 'superseded', currentUrl: contents.getURL() };
      }
    },
    focus: () => {
      if (window.isMinimized()) window.restore();
      window.show();
      window.focus();
    },
    destroy: () => {
      if (!window.isDestroyed()) window.destroy();
    },
    onClosed: listener => window.on('closed', listener),
  };
}

/** Electron rejects loadURL with ERR_ABORTED (-3) when another main-frame navigation replaces it. */
function isAbortedLoad(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  return ('code' in error && error.code === 'ERR_ABORTED') || ('errno' in error && error.errno === -3);
}
