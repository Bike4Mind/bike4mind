import {
  CLIENT_REQUEST_MAX_PAYLOAD_BYTES,
  HOST_ERROR_CODES,
  HostRequestError,
  MAX_SCREEN_SOURCES,
  MAX_SCREEN_SOURCE_NAME_LENGTH,
  payloadBytes,
} from '@shared/hostProtocol';
import type { DesktopScreen } from '../chat/screen/desktopScreen';
import { TOOL_IMAGE_MAX_EDGE } from '../chat/tools/toolImages';
import type { ClientCapabilityHandlers } from './ClientRequestHandlers';

/** Each step shrinks the long edge to this share; a capture is retried at most SCALE_STEPS times. */
const SCALE_FACTOR = 0.75;
const SCALE_STEPS = 8;

const refuse = (code: number, message: string): HostRequestError => new HostRequestError({ code, message });

/**
 * Serves the screen to the local host (client/screen.*). The list never raises the OS permission
 * prompt, and names only what is open while access is granted; a capture asked for before the OS
 * has been asked raises it, so the user is prompted when they approved a capture, not before.
 * A capture is taken at TOOL_IMAGE_MAX_EDGE and, when its reply would be over the payload cap,
 * scaled down by SCALE_FACTOR, up to SCALE_STEPS times, so a large display answers with a smaller image
 * rather than an error.
 */
export function screenCaptureHandlers(
  screen: DesktopScreen,
  maxPayloadBytes: number = CLIENT_REQUEST_MAX_PAYLOAD_BYTES,
  log?: (message: string) => void
): ClientCapabilityHandlers<'screenCapture'> {
  const reply = (png: Buffer) => ({ mediaType: 'image/png', base64: png.toString('base64') });

  return {
    'client/screen.list': async () => {
      const access = screen.access();
      if (access !== 'granted') return { access: { state: access }, sources: [] };
      const listed = await screen.list();
      return {
        access: { state: access },
        sources: listed
          .slice(0, MAX_SCREEN_SOURCES)
          .map(source => ({ ...source, name: source.name.slice(0, MAX_SCREEN_SOURCE_NAME_LENGTH) })),
      };
    },
    'client/screen.capture': async ({ display }) => {
      const access = screen.access();
      if (access !== 'granted') {
        // Listing is what makes macOS ask; the answer applies only after the app relaunches.
        if (access === 'not-determined')
          await screen.list().catch(error => log?.(`Could not raise the screen recording prompt: ${String(error)}`));
        throw refuse(HOST_ERROR_CODES.capabilityUnavailable, `Screen capture is not allowed here (${access})`);
      }
      const id = display ?? (await screen.focusedScreenId());
      let png = id ? await screen.capture(id, TOOL_IMAGE_MAX_EDGE) : null;
      if (!png) {
        throw refuse(HOST_ERROR_CODES.sourceUnavailable, 'The window or screen is gone, minimized or blank');
      }
      for (let step = 0; step < SCALE_STEPS && payloadBytes(reply(png)) > maxPayloadBytes; step++) {
        png = screen.scale(png, SCALE_FACTOR);
      }
      if (payloadBytes(reply(png)) > maxPayloadBytes) {
        throw refuse(HOST_ERROR_CODES.payloadTooLarge, 'The capture is too large to send');
      }
      return reply(png);
    },
  };
}
