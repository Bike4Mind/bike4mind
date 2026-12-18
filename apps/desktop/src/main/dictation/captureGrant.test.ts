import { describe, expect, it, vi } from 'vitest';
import { installCaptureGrant } from './captureGrant';

type RequestHandler = (
  contents: { id: number },
  permission: string,
  callback: (granted: boolean) => void,
  details: Record<string, unknown>
) => void;
type CheckHandler = (
  contents: { id: number } | null,
  permission: string,
  origin: string,
  details: Record<string, unknown>
) => boolean;

function install(appRenderers: number[]) {
  let request: RequestHandler | undefined;
  let check: CheckHandler | undefined;
  installCaptureGrant(
    {
      setPermissionRequestHandler: vi.fn(handler => (request = handler as unknown as RequestHandler)),
      setPermissionCheckHandler: vi.fn(handler => (check = handler as unknown as CheckHandler)),
    },
    id => appRenderers.includes(id)
  );
  const ask = (id: number, permission: string, details: Record<string, unknown>) => {
    const callback = vi.fn();
    request?.({ id }, permission, callback, details);
    return callback.mock.calls[0]?.[0];
  };
  return { ask, check: check as CheckHandler };
}

describe('installCaptureGrant', () => {
  it('grants the microphone, and only the microphone, to the top frame of an app window', () => {
    const { ask } = install([1]);
    expect(ask(1, 'media', { mediaTypes: ['audio'], isMainFrame: true })).toBe(true);
    expect(ask(1, 'media', { mediaTypes: ['audio', 'video'], isMainFrame: true })).toBe(false);
    expect(ask(1, 'media', { mediaTypes: ['video'], isMainFrame: true })).toBe(false);
    expect(ask(1, 'media', { isMainFrame: true })).toBe(false);
  });

  it('refuses capture from a frame inside the page and from a window that is not an app window', () => {
    const { ask } = install([1]);
    expect(ask(1, 'media', { mediaTypes: ['audio'], isMainFrame: false })).toBe(false);
    expect(ask(2, 'media', { mediaTypes: ['audio'], isMainFrame: true })).toBe(false);
  });

  it('leaves every other permission as the default session had it', () => {
    const { ask, check } = install([1]);
    expect(ask(2, 'clipboard-sanitized-write', { isMainFrame: true })).toBe(true);
    expect(check({ id: 2 }, 'notifications', 'file://', { isMainFrame: true })).toBe(true);
  });

  it('answers the permission check the same way', () => {
    const { check } = install([1]);
    expect(check({ id: 1 }, 'media', 'file://', { mediaType: 'audio', isMainFrame: true })).toBe(true);
    expect(check({ id: 1 }, 'media', 'file://', { mediaType: 'video', isMainFrame: true })).toBe(false);
    expect(check({ id: 1 }, 'media', 'file://', { mediaType: 'unknown', isMainFrame: true })).toBe(false);
    expect(check({ id: 2 }, 'media', 'file://', { mediaType: 'audio', isMainFrame: true })).toBe(false);
    expect(check(null, 'media', 'file://', { mediaType: 'audio', isMainFrame: true })).toBe(false);
  });
});
