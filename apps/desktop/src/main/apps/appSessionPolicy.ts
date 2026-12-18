import type { Session } from 'electron';
import { APP_URL_SCHEME, type AppId } from '@bike4mind/common';
import { isAllowedAppRequest } from './appProtocol';

/** The parts of an Electron Session the policy sets; tests pass a recording fake. */
export type AppPolicySession = Pick<
  Session,
  | 'protocol'
  | 'webRequest'
  | 'setPermissionRequestHandler'
  | 'setPermissionCheckHandler'
  | 'setDevicePermissionHandler'
  | 'setDisplayMediaRequestHandler'
  | 'setProxy'
  | 'on'
>;

/**
 * Every app session's traffic that is not served by its own `b4m-app` handler goes to this proxy,
 * which is a closed loopback port. HTTP(S) from the page never gets here: onBeforeRequest has
 * already cancelled it. What it catches is traffic that does not pass through onBeforeRequest,
 * WebRTC's TCP candidates among it. A SOCKS5 proxy also resolves names on the proxy side, so a
 * proxied connection makes no local DNS lookup. `<-loopback>` removes Chromium's implicit loopback
 * bypass, so localhost goes to the proxy too.
 */
export const APP_SESSION_PROXY = {
  mode: 'fixed_servers',
  proxyRules: 'socks5://127.0.0.1:9',
  proxyBypassRules: '<-loopback>',
} as const;

/**
 * WebRTC may use only proxied connections: no host or server-reflexive candidates, and with the
 * proxy above no relay either. Set per webContents (appWindowPolicy.ts).
 */
export const APP_WEBRTC_IP_HANDLING_POLICY = 'disable_non_proxied_udp' as const;

/**
 * Install the whole policy on a new app session before anything can load in it: its own scheme
 * handler, no permission, device, capture or download, no request outside its own origin, and
 * the closed proxy. Resolves once the proxy is in effect.
 */
export async function applyAppSessionPolicy(
  session: AppPolicySession,
  appId: AppId,
  requestHandler: (request: Request) => Promise<Response>
): Promise<void> {
  // Electron's global protocol.handle serves only the default session.
  session.protocol.handle(APP_URL_SCHEME, requestHandler);

  session.setPermissionRequestHandler((_webContents, _permission, callback) => callback(false));
  session.setPermissionCheckHandler(() => false);
  session.setDevicePermissionHandler(() => false);
  // An empty answer rejects the capture request.
  session.setDisplayMediaRequestHandler((_request, callback) => callback({}));
  // Unhandled, these pickers would select the first device on their own.
  session.on('select-hid-device', (event, _details, callback) => {
    event.preventDefault();
    callback();
  });
  session.on('select-serial-port', (event, _ports, _webContents, callback) => {
    event.preventDefault();
    callback('');
  });
  session.on('select-usb-device', (event, _details, callback) => {
    event.preventDefault();
    callback();
  });
  session.on('will-download', event => event.preventDefault());

  session.webRequest.onBeforeRequest((details, callback) =>
    callback({ cancel: !isAllowedAppRequest(appId, details.url) })
  );
  await session.setProxy({ ...APP_SESSION_PROXY });
}
