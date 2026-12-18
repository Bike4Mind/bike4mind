import { describe, expect, it, vi } from 'vitest';
import { LOCAL_HOST_ID } from '@shared/hostBridge';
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
import { ClientRequestHandlers } from './ClientRequestHandlers';
import { screenCaptureHandlers } from './screenCaptureHandlers';

const local = { hostId: LOCAL_HOST_ID, windowId: 1 };

function fakeScreen(overrides: Partial<DesktopScreen> = {}) {
  const screen = {
    access: vi.fn<DesktopScreen['access']>(() => 'granted'),
    list: vi.fn<DesktopScreen['list']>(async () => [
      { id: 'screen:1:0', kind: 'screen', name: 'Built-in Display' },
      { id: 'window:7:0', kind: 'window', name: 'My App' },
    ]),
    capture: vi.fn<DesktopScreen['capture']>(async () => Buffer.from('png')),
    focusedScreenId: vi.fn<DesktopScreen['focusedScreenId']>(async () => 'screen:2:0'),
    scale: vi.fn<DesktopScreen['scale']>(png => png.subarray(0, Math.floor(png.length * 0.75))),
    ...overrides,
  };
  const handlers = new ClientRequestHandlers();
  handlers.register('screenCapture', screenCaptureHandlers(screen));
  return { screen, handlers };
}

async function codeOf(promise: Promise<unknown>): Promise<number> {
  const error = await promise.then(
    () => undefined,
    (reason: unknown) => reason
  );
  if (!(error instanceof HostRequestError)) throw new Error(`expected a HostRequestError, got ${String(error)}`);
  return error.code;
}

describe('screenCaptureHandlers: client/screen.list', () => {
  it('lists what is open while access is granted', async () => {
    const { handlers } = fakeScreen();
    await expect(handlers.handle(local, 'client/screen.list', {})).resolves.toEqual({
      access: { state: 'granted' },
      sources: [
        { id: 'screen:1:0', kind: 'screen', name: 'Built-in Display' },
        { id: 'window:7:0', kind: 'window', name: 'My App' },
      ],
    });
  });

  it.each(['not-determined', 'denied', 'unsupported'] as const)(
    'reports %s and lists nothing, so the OS prompt is never raised by a list',
    async state => {
      const { handlers, screen } = fakeScreen({ access: () => state });
      await expect(handlers.handle(local, 'client/screen.list', {})).resolves.toEqual({
        access: { state },
        sources: [],
      });
      expect(screen.list).not.toHaveBeenCalled();
    }
  );

  it('caps the count and the title length of what it sends', async () => {
    const many = Array.from({ length: MAX_SCREEN_SOURCES + 40 }, (_, index) => ({
      id: `window:${index}:0`,
      kind: 'window' as const,
      name: 'x'.repeat(MAX_SCREEN_SOURCE_NAME_LENGTH + 100),
    }));
    const { handlers } = fakeScreen({ list: async () => many });
    const result = (await handlers.handle(local, 'client/screen.list', {})) as {
      sources: { name: string }[];
    };
    expect(result.sources).toHaveLength(MAX_SCREEN_SOURCES);
    expect(result.sources.every(source => source.name.length === MAX_SCREEN_SOURCE_NAME_LENGTH)).toBe(true);
  });
});

describe('screenCaptureHandlers: client/screen.capture', () => {
  it('captures the named source at the tool image size, as a PNG', async () => {
    const { handlers, screen } = fakeScreen();
    await expect(handlers.handle(local, 'client/screen.capture', { display: 'window:7:0' })).resolves.toEqual({
      mediaType: 'image/png',
      base64: Buffer.from('png').toString('base64'),
    });
    expect(screen.capture).toHaveBeenCalledWith('window:7:0', TOOL_IMAGE_MAX_EDGE);
  });

  it('captures the display of the focused window when none is named', async () => {
    const { handlers, screen } = fakeScreen();
    await handlers.handle(local, 'client/screen.capture', {});
    expect(screen.capture).toHaveBeenCalledWith('screen:2:0', TOOL_IMAGE_MAX_EDGE);
  });

  it('answers sourceUnavailable for a source that is gone or blank, and for no display', async () => {
    const gone = fakeScreen({ capture: async () => null });
    expect(await codeOf(gone.handlers.handle(local, 'client/screen.capture', { display: 'window:9:0' }))).toBe(
      HOST_ERROR_CODES.sourceUnavailable
    );
    const none = fakeScreen({ focusedScreenId: async () => null });
    expect(await codeOf(none.handlers.handle(local, 'client/screen.capture', {}))).toBe(
      HOST_ERROR_CODES.sourceUnavailable
    );
  });

  it('refuses without access, and raises the OS prompt only when it has not been asked', async () => {
    for (const state of ['denied', 'unsupported', 'not-determined'] as const) {
      const { handlers, screen } = fakeScreen({ access: () => state });
      expect(await codeOf(handlers.handle(local, 'client/screen.capture', {}))).toBe(
        HOST_ERROR_CODES.capabilityUnavailable
      );
      expect(screen.capture).not.toHaveBeenCalled();
      expect(screen.list).toHaveBeenCalledTimes(state === 'not-determined' ? 1 : 0);
    }
  });

  describe('a capture over the payload cap', () => {
    const cap = 1_000;
    const handlersFor = (png: Buffer, scale: DesktopScreen['scale']) => {
      const screen = fakeScreen({ capture: async () => png, scale: vi.fn(scale) }).screen;
      const handlers = new ClientRequestHandlers(cap);
      handlers.register('screenCapture', screenCaptureHandlers(screen, cap));
      return { handlers, screen };
    };

    it('is scaled down to 3/4 per step until its reply fits, not refused', async () => {
      const { handlers, screen } = handlersFor(Buffer.alloc(900), png =>
        png.subarray(0, Math.floor(png.length * 0.75))
      );
      const result = (await handlers.handle(local, 'client/screen.capture', {})) as { base64: string };
      expect(payloadBytes(result)).toBeLessThanOrEqual(cap);
      expect(screen.scale).toHaveBeenCalled();
      expect(screen.scale).toHaveBeenCalledWith(expect.any(Buffer), 0.75);
    });

    it('is left alone when it already fits', async () => {
      const { handlers, screen } = handlersFor(Buffer.alloc(100), png => png);
      await handlers.handle(local, 'client/screen.capture', {});
      expect(screen.scale).not.toHaveBeenCalled();
    });

    it('is refused as too large only when 8 steps cannot make it fit', async () => {
      const { handlers, screen } = handlersFor(Buffer.alloc(900), png => png);
      expect(await codeOf(handlers.handle(local, 'client/screen.capture', {}))).toBe(HOST_ERROR_CODES.payloadTooLarge);
      expect(screen.scale).toHaveBeenCalledTimes(8);
    });

    it('uses the protocol cap by default', () => {
      expect(CLIENT_REQUEST_MAX_PAYLOAD_BYTES).toBe(8 * 1024 * 1024);
    });
  });
});

describe('screenCaptureHandlers: local host only', () => {
  it.each(['client/screen.list', 'client/screen.capture'])('refuses %s from any other host', async method => {
    const { handlers, screen } = fakeScreen();
    expect(await codeOf(handlers.handle({ hostId: 'devbox', windowId: 1 }, method, {}))).toBe(
      HOST_ERROR_CODES.capabilityUnavailable
    );
    expect(screen.list).not.toHaveBeenCalled();
    expect(screen.capture).not.toHaveBeenCalled();
  });

  it('is listed for the local host only', () => {
    const { handlers } = fakeScreen();
    expect(handlers.capabilitiesFor(LOCAL_HOST_ID)).toEqual(['screenCapture']);
    expect(handlers.capabilitiesFor('devbox')).toBeNull();
  });
});
