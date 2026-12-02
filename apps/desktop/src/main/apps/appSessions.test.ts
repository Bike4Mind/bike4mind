import { describe, expect, it, vi } from 'vitest';
import { AppSessionFactory, appPartition, type AppSessionPort } from './appSessions';
import { appId } from './__tests__/support';

function fakeSession(log: string[]): AppSessionPort {
  return {
    handleScheme: vi.fn(scheme => log.push(`handle:${scheme}`)),
    denyAllPermissions: vi.fn(() => log.push('deny')),
    blockDownloads: vi.fn(() => log.push('downloads')),
    restrictRequests: vi.fn(() => log.push('requests')),
    clearData: vi.fn(async () => undefined),
  };
}

describe('AppSessionFactory', () => {
  it("creates each app's own partition and configures it fully before handing it out", () => {
    const log: string[] = [];
    const partitions: string[] = [];
    const handlers = new Map<string, unknown>();
    const factory = new AppSessionFactory({
      fromPartition: partition => {
        partitions.push(partition);
        return fakeSession(log);
      },
      requestHandlerFor: id => {
        const handler = async () => new Response(id);
        handlers.set(id, handler);
        return handler;
      },
      isAllowedRequest: () => false,
    });

    const one = factory.sessionFor(appId('app-one'));
    expect(log).toEqual(['handle:b4m-app', 'deny', 'downloads', 'requests']);
    expect(one.handleScheme).toHaveBeenCalledWith('b4m-app', handlers.get('app-one'));

    expect(factory.sessionFor(appId('app-one'))).toBe(one);
    factory.sessionFor(appId('app-two'));
    expect(partitions).toEqual([appPartition(appId('app-one')), appPartition(appId('app-two'))]);
    expect(partitions).toEqual(['persist:app-app-one', 'persist:app-app-two']);
  });

  it("filters the session's requests by its own app", () => {
    const captured: { filter?: (url: string) => boolean } = {};
    const isAllowedRequest = vi.fn(() => true);
    const factory = new AppSessionFactory({
      fromPartition: () => ({ ...fakeSession([]), restrictRequests: allow => (captured.filter = allow) }),
      requestHandlerFor: () => async () => new Response(''),
      isAllowedRequest,
    });
    factory.sessionFor(appId('app-one'));
    captured.filter?.('https://example.com/');
    expect(isAllowedRequest).toHaveBeenCalledWith('app-one', 'https://example.com/');
  });

  it("clears only the named app's data", async () => {
    const sessions = new Map<string, AppSessionPort>();
    const factory = new AppSessionFactory({
      fromPartition: partition => {
        const session = fakeSession([]);
        sessions.set(partition, session);
        return session;
      },
      requestHandlerFor: () => async () => new Response(''),
      isAllowedRequest: () => false,
    });
    factory.sessionFor(appId('app-one'));
    factory.sessionFor(appId('app-two'));

    await factory.clearData(appId('app-one'));

    expect(sessions.get('persist:app-app-one')?.clearData).toHaveBeenCalledTimes(1);
    expect(sessions.get('persist:app-app-two')?.clearData).not.toHaveBeenCalled();
  });
});
