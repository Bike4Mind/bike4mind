import { describe, expect, it, vi } from 'vitest';
import { HOST_ERROR_CODES, hostFailure, hostResult, type HostRequest } from '@shared/hostProtocol';
import { screenCapture } from '../main/chat/tools/screenTools';
import type { ToolContext } from '../main/chat/tools/types';
import { clientScreenCapturer } from './clientScreenCapturer';
import { ClientRequestError, ClientRequestRouter } from './server/ClientRequestRouter';

const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);
const PNG = { mediaType: 'image/png', base64: PNG_BYTES.toString('base64') };
const SOURCES = [
  { id: 'screen:1:0', kind: 'screen' as const, name: 'Built-in Display' },
  { id: 'window:7:0', kind: 'window' as const, name: 'My App - Dev' },
];

/** A router with one attached app window whose answers `answer` decides. */
function withApp(answer: (request: HostRequest) => unknown, options: { timeoutMs?: number } = {}) {
  const router = new ClientRequestRouter(options);
  const requests: HostRequest[] = [];
  const peer = router.attach(request => {
    requests.push(request);
    const reply = answer(request);
    if (reply !== undefined) queueMicrotask(() => peer.receive(reply as Parameters<typeof peer.receive>[0]));
  });
  peer.declare(['screenCapture']);
  return { router, requests, capturer: clientScreenCapturer(router, 'Bike4Mind') };
}

describe('clientScreenCapturer', () => {
  it('lists through client/screen.list and words a denied state itself', async () => {
    const { capturer, requests } = withApp(request =>
      hostResult(request.id, { access: { state: 'denied' }, sources: [] })
    );
    const { access, sources } = await capturer.inspect();
    expect(requests.map(request => request.method)).toEqual(['client/screen.list']);
    expect(sources).toEqual([]);
    expect(access).toMatchObject({
      state: 'denied',
      message: expect.stringMatching(/not allowed for Bike4Mind[\s\S]*Screen & System Audio Recording/),
    });
  });

  it('passes a granted list through', async () => {
    const { capturer } = withApp(request => hostResult(request.id, { access: { state: 'granted' }, sources: SOURCES }));
    await expect(capturer.inspect()).resolves.toEqual({ access: { state: 'granted' }, sources: SOURCES });
  });

  it('captures a source by id and returns its PNG bytes', async () => {
    const { capturer, requests } = withApp(request => hostResult(request.id, PNG));
    await expect(capturer.capture('window:7:0')).resolves.toEqual(PNG_BYTES);
    expect(requests[0]).toMatchObject({ method: 'client/screen.capture', params: { display: 'window:7:0' } });
  });

  it('answers null for a source that closed since it was listed, not an error', async () => {
    const { capturer } = withApp(request =>
      hostFailure(request.id, HOST_ERROR_CODES.sourceUnavailable, 'The window or screen is gone')
    );
    await expect(capturer.capture('window:7:0')).resolves.toBeNull();
  });

  it('refuses a capture that is not a PNG', async () => {
    const { capturer } = withApp(request => hostResult(request.id, { mediaType: 'image/jpeg', base64: 'AA==' }));
    await expect(capturer.capture('screen:1:0')).rejects.toThrow(/not a PNG/);
  });

  it('raises the OS prompt through a capture and ignores its refusal', async () => {
    const { capturer, requests } = withApp(request =>
      hostFailure(request.id, HOST_ERROR_CODES.capabilityUnavailable, 'not allowed (not-determined)')
    );
    await expect(capturer.requestAccess()).resolves.toBeUndefined();
    expect(requests[0]).toMatchObject({ method: 'client/screen.capture', params: {} });
  });

  describe('as the screen_capture tool', () => {
    const toolContext = (capturer: ReturnType<typeof clientScreenCapturer>): ToolContext =>
      ({
        roots: [],
        signal: new AbortController().signal,
        screen: { capturer, keepScreenshot: vi.fn(async () => undefined) },
        images: {
          vision: true,
          prepare: (bytes: Buffer) => ({
            bytes,
            mediaType: 'image/png',
            width: 8,
            height: 8,
            sourceWidth: 8,
            sourceHeight: 8,
          }),
        },
        report: { image: vi.fn(), media: vi.fn(), label: vi.fn() },
      }) as unknown as ToolContext;

    it('works with an app window attached', async () => {
      const { capturer } = withApp(request =>
        request.method === 'client/screen.list'
          ? hostResult(request.id, { access: { state: 'granted' }, sources: SOURCES })
          : hostResult(request.id, PNG)
      );
      await expect(screenCapture.run({ target: 'my app' }, toolContext(capturer))).resolves.toMatch(
        /Captured the window "My App - Dev"/
      );
    });

    it('reports a window that closed since the list as the usual error, not a timeout', async () => {
      const { capturer } = withApp(request =>
        request.method === 'client/screen.list'
          ? hostResult(request.id, { access: { state: 'granted' }, sources: SOURCES })
          : hostFailure(request.id, HOST_ERROR_CODES.sourceUnavailable, 'gone')
      );
      await expect(screenCapture.run({ target: 'my app' }, toolContext(capturer))).rejects.toThrow(
        /Could not capture the window "My App - Dev": it closed, or it is minimized/
      );
    });

    it('turns an app that never answers into a tool error after the timeout', async () => {
      vi.useFakeTimers();
      try {
        const { capturer } = withApp(() => undefined, { timeoutMs: 60_000 });
        const run = screenCapture.run({ target: 'my app' }, toolContext(capturer));
        const failure = expect(run).rejects.toThrow(/was not answered within 60 s/);
        await vi.advanceTimersByTimeAsync(60_000);
        await failure;
        await expect(run).rejects.toBeInstanceOf(ClientRequestError);
      } finally {
        vi.useRealTimers();
      }
    });

    it('says the usual thing when macOS has not been asked, after raising its prompt', async () => {
      const { capturer, requests } = withApp(request =>
        request.method === 'client/screen.list'
          ? hostResult(request.id, { access: { state: 'not-determined' }, sources: [] })
          : hostFailure(request.id, HOST_ERROR_CODES.capabilityUnavailable, 'not allowed')
      );
      await expect(screenCapture.run({ target: 'my app' }, toolContext(capturer))).rejects.toThrow(
        /has not allowed Screen Recording[\s\S]*Do not try to change the setting yourself/
      );
      expect(requests.map(request => request.method)).toEqual(['client/screen.list', 'client/screen.capture']);
    });
  });
});
