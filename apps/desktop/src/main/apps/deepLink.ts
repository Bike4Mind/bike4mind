import { isAppId, type AppId } from '@bike4mind/common';

/** Must match `mac.protocols` in electron-builder.yml. Not `b4m-app:`, which serves app content inside Desktop. */
export const DEEP_LINK_SCHEME = 'bike4mind';

const OPEN_APP_PREFIX = `${DEEP_LINK_SCHEME}://open-app/`;

/**
 * The app a link asks to open, or null. Any web page or program can send one, so the whole link
 * must be the prefix and an app id: no query, fragment, trailing slash or percent-encoding.
 */
export function appIdFromDeepLink(url: string): AppId | null {
  if (!url.startsWith(OPEN_APP_PREFIX)) return null;
  const appId = url.slice(OPEN_APP_PREFIX.length);
  return isAppId(appId) ? appId : null;
}

type OpenUrlHost = {
  on(event: 'open-url', listener: (event: { preventDefault(): void }, url: string) => void): unknown;
};

/**
 * Listen for app links. On macOS a link that launched the app can arrive before `ready`, so call
 * this at import time; links are held until the returned function is given something to open them.
 */
export function listenForAppLinks(host: OpenUrlHost): (open: (appId: AppId) => void) => void {
  const held = new Set<AppId>();
  let deliver: ((appId: AppId) => void) | null = null;
  host.on('open-url', (event, url) => {
    event.preventDefault();
    const appId = appIdFromDeepLink(url);
    if (appId === null) return;
    if (deliver) deliver(appId);
    else held.add(appId);
  });
  return open => {
    deliver = open;
    for (const appId of held) open(appId);
    held.clear();
  };
}
