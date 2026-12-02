import { describe, expect, it, vi } from 'vitest';
import { LOCAL_HOST_ID } from '@shared/hostBridge';
import { HOST_ERROR_CODES, HostRequestError } from '@shared/hostProtocol';
import { ClientRequestHandlers } from './ClientRequestHandlers';

const PNG = { mediaType: 'image/png', base64: 'AA==' };
const local = { hostId: LOCAL_HOST_ID, windowId: 7 };

async function errorOf(promise: Promise<unknown>): Promise<HostRequestError> {
  const error = await promise.then(
    () => undefined,
    (reason: unknown) => reason
  );
  if (!(error instanceof HostRequestError)) throw new Error(`expected a HostRequestError, got ${String(error)}`);
  return error;
}

/** A test-only screen capture; the real handlers are screenCaptureHandlers. */
function withTestCapture(maxPayloadBytes?: number) {
  const handlers = new ClientRequestHandlers(maxPayloadBytes);
  const capture = vi.fn(async () => PNG);
  handlers.register('screenCapture', {
    'client/screen.capture': capture,
    'client/screen.list': async () => ({ access: { state: 'granted' as const }, sources: [] }),
  });
  return { handlers, capture };
}

describe('ClientRequestHandlers', () => {
  it('offers nothing until a capability is registered, and then to the local host only', () => {
    expect(new ClientRequestHandlers().capabilitiesFor(LOCAL_HOST_ID)).toEqual([]);
    const { handlers } = withTestCapture();
    expect(handlers.capabilitiesFor(LOCAL_HOST_ID)).toEqual(['screenCapture']);
    expect(handlers.capabilitiesFor('devbox')).toBeNull();
  });

  it('serves a registered request from the local host, with where it came from', async () => {
    const { handlers, capture } = withTestCapture();
    await expect(handlers.handle(local, 'client/screen.capture', { display: '1' })).resolves.toEqual(PNG);
    expect(capture).toHaveBeenCalledWith({ display: '1' }, local);
  });

  it('refuses a client request from any host but the local one, registered or not', async () => {
    const { handlers, capture } = withTestCapture();
    for (const method of ['client/screen.capture', 'client/screen.list', 'client/browser.closeSession']) {
      const error = await errorOf(handlers.handle({ hostId: 'devbox', windowId: 7 }, method, {}));
      expect(error.code).toBe(HOST_ERROR_CODES.capabilityUnavailable);
    }
    expect(capture).not.toHaveBeenCalled();
  });

  it('refuses what it does not offer, does not know, or cannot parse', async () => {
    const { handlers } = withTestCapture();
    const sessionParams = { sessionId: 's1', request: {} };
    expect((await errorOf(handlers.handle(local, 'client/model.capture', sessionParams))).code).toBe(
      HOST_ERROR_CODES.capabilityUnavailable
    );
    expect((await errorOf(handlers.handle(local, 'client/teleport', {}))).code).toBe(HOST_ERROR_CODES.methodNotFound);
    expect((await errorOf(handlers.handle(local, 'client/screen.capture', { extra: 1 }))).code).toBe(
      HOST_ERROR_CODES.invalidParams
    );
  });

  it('refuses a result over the payload cap with payloadTooLarge', async () => {
    const { handlers } = withTestCapture(16);
    const error = await errorOf(handlers.handle(local, 'client/screen.capture', {}));
    expect(error.code).toBe(HOST_ERROR_CODES.payloadTooLarge);
  });

  it('registers a capability once', () => {
    const { handlers } = withTestCapture();
    expect(() =>
      handlers.register('screenCapture', {
        'client/screen.capture': async () => PNG,
        'client/screen.list': async () => ({ access: { state: 'granted' as const }, sources: [] }),
      })
    ).toThrow();
  });
});
