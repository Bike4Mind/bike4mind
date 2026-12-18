import { HOST_ERROR_CODES, type ScreenAccessState } from '@shared/hostProtocol';
import type { ScreenAccess, ScreenCapturer } from '../main/chat/tools/types';
import { ClientRequestError, type ClientRequestRouter } from './server/ClientRequestRouter';

const MAC_SETTINGS = 'System Settings > Privacy & Security > Screen & System Audio Recording';

/** The one place the model and the user are told why capture is not allowed; the app reports only the state. */
function describeAccess(state: ScreenAccessState['state'], appName: string): ScreenAccess {
  switch (state) {
    case 'granted':
    case 'not-determined':
      return { state };
    case 'denied':
      return {
        state,
        message:
          `Screen Recording is not allowed for ${appName}, so other apps' windows cannot be captured. Ask the user to ` +
          `turn it on for ${appName} in ${MAC_SETTINGS}, then quit and reopen ${appName}. Do not try to change the setting yourself.`,
      };
    case 'unsupported':
      return {
        state,
        message:
          'Window capture is not supported in a Wayland session. Ask the user for a screenshot, or to run the app under X11.',
      };
  }
}

/**
 * The screen as a connected Bike4Mind app window offers it, over client/screen.list and
 * client/screen.capture. The same on a host in the app's own process and in the daemon, so
 * nothing here knows which one it is. Rejects with ClientRequestError when the app is gone,
 * slow or refuses, which the tool shows as its error.
 */
export function clientScreenCapturer(router: Pick<ClientRequestRouter, 'request'>, appName: string): ScreenCapturer {
  return {
    async inspect() {
      const { access, sources } = await router.request('client/screen.list', {});
      return { access: describeAccess(access.state, appName), sources };
    },
    async requestAccess() {
      // Best effort: the app raises the OS prompt and refuses the capture. What the user must do
      // next is told by the caller, so a refusal, or an app that went away, changes nothing.
      await router.request('client/screen.capture', {}).catch(error => {
        if (!(error instanceof ClientRequestError)) throw error;
      });
    },
    async capture(id) {
      try {
        const { mediaType, base64 } = await router.request('client/screen.capture', { display: id });
        if (mediaType !== 'image/png') throw new Error(`The app sent a ${mediaType} capture, not a PNG`);
        const bytes = Buffer.from(base64, 'base64');
        return bytes.length > 0 ? bytes : null;
      } catch (error) {
        // It closed, or cannot be captured now: the tool tells the model to list the windows again.
        if (error instanceof ClientRequestError && error.code === HOST_ERROR_CODES.sourceUnavailable) return null;
        throw error;
      }
    },
  };
}
