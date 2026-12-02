import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HOST_ERROR_CODES, type HostProtocolVersion, type HostResponse } from '@shared/hostProtocol';
import { ACCOUNT, FakeHost, type FakeConnection } from './__fixtures__/fakeHost';
import { ClientRequestHandlers } from './ClientRequestHandlers';
import { ConnectionManager, LOCAL_HOST_ID, type HostClientEndpoint } from './ConnectionManager';

const PNG = { mediaType: 'image/png', base64: 'AA==' };
const REMOTE_HOST_ID = 'devbox';

const settle = () => vi.advanceTimersByTimeAsync(0);

const windowEndpoint = (id: number): HostClientEndpoint => ({
  id,
  deliver: () => undefined,
  onClosed: () => undefined,
  isClosed: () => false,
});

const initializeParams = (connection: FakeConnection) =>
  connection.requests.filter(request => request.method === 'host/initialize').map(request => request.params);

const focusReports = (host: FakeHost) =>
  host.connections.flatMap(connection => connection.requests.filter(request => request.method === 'client/focus'));

function errorCode(response: HostResponse): number | undefined {
  return 'error' in response ? response.error.code : undefined;
}

function setUp(options: { localProtocol?: HostProtocolVersion; offerNothing?: boolean } = {}) {
  const local = new FakeHost();
  const remote = new FakeHost();
  for (const host of [local, remote]) host.capabilities = ['clientRequests'];
  if (options.localProtocol) local.protocol = options.localProtocol;
  // A test-only capability: the app registers none of its own yet.
  const clientRequests = new ClientRequestHandlers();
  const capture = vi.fn(async () => PNG);
  if (!options.offerNothing)
    clientRequests.register('screenCapture', {
      'client/screen.capture': capture,
      'client/screen.list': async () => ({ access: { state: 'granted' as const }, sources: [] }),
    });
  const manager = new ConnectionManager({
    client: { clientId: 'client-1', clientName: 'Desktop', clientVersion: '1.0.0' },
    account: { current: () => ACCOUNT, onChanged: () => () => undefined },
    clientRequests,
  });
  manager.register(LOCAL_HOST_ID, local.connector, { label: 'This computer', kind: 'local' });
  manager.register(REMOTE_HOST_ID, remote.connector, { label: 'devbox', kind: 'remote' });
  /** Opens window `id`'s connection to `hostId` with an ordinary request. */
  const openWindow = async (id: number, hostId: string) => {
    await settle();
    const response = manager.request(windowEndpoint(id), hostId, 'session/list', {});
    await settle();
    expect(await response).toMatchObject({ ok: true });
  };
  return { local, remote, manager, capture, openWindow };
}

beforeEach(() => {
  vi.useFakeTimers({ now: 1_000_000 });
});

afterEach(() => {
  vi.useRealTimers();
});

describe('ConnectionManager: client capabilities', () => {
  it("lists client capabilities on the local host's window connections only", async () => {
    const { local, remote, openWindow } = setUp();
    await openWindow(1, LOCAL_HOST_ID);
    await openWindow(1, REMOTE_HOST_ID);

    const [localControl, localWindow] = local.connections;
    if (!localControl || !localWindow) throw new Error('expected a control and a window connection');
    expect(initializeParams(localControl)).toEqual([
      expect.not.objectContaining({ clientCapabilities: expect.anything() }),
    ]);
    expect(initializeParams(localWindow)).toEqual([expect.objectContaining({ clientCapabilities: ['screenCapture'] })]);

    expect(remote.connections).toHaveLength(2);
    for (const connection of remote.connections) {
      for (const params of initializeParams(connection)) expect(params).not.toHaveProperty('clientCapabilities');
    }
  });

  it("lists none on main's own windowless client, so no client request is routed to it", async () => {
    const { local, manager } = setUp();
    await settle();
    const appClient: HostClientEndpoint = { ...windowEndpoint(-1), offersClientRequests: false };
    const response = manager.request(appClient, LOCAL_HOST_ID, 'session/list', {});
    await settle();
    expect(await response).toMatchObject({ ok: true });
    manager.windowFocused(-1);
    await settle();

    const [, appConnection] = local.connections;
    if (!appConnection) throw new Error("expected main's own connection");
    expect(initializeParams(appConnection)).toEqual([
      expect.not.objectContaining({ clientCapabilities: expect.anything() }),
    ]);
    expect(focusReports(local)).toEqual([]);
  });

  it('serves a client request from the local host and refuses one from a remote host', async () => {
    const { local, remote, capture, openWindow } = setUp();
    await openWindow(1, LOCAL_HOST_ID);
    await openWindow(1, REMOTE_HOST_ID);

    const localWindow = local.connections[1];
    if (!localWindow) throw new Error('expected a local window connection');
    await expect(localWindow.hostAsks('client/screen.capture', {})).resolves.toMatchObject({ result: PNG });
    expect(capture).toHaveBeenCalledWith({}, { hostId: LOCAL_HOST_ID, windowId: 1 });

    capture.mockClear();
    for (const connection of remote.connections) {
      const response = await connection.hostAsks('client/screen.capture', {});
      expect(errorCode(response)).toBe(HOST_ERROR_CODES.capabilityUnavailable);
    }
    expect(capture).not.toHaveBeenCalled();
  });

  it('reports a window focus to the local host, also once a connection opened after the focus', async () => {
    const { local, remote, manager, openWindow } = setUp();
    await openWindow(1, LOCAL_HOST_ID);
    await openWindow(1, REMOTE_HOST_ID);
    manager.windowFocused(1);
    await settle();
    expect(focusReports(local)).toHaveLength(1);

    manager.windowFocused(2);
    await openWindow(2, LOCAL_HOST_ID);
    await openWindow(2, REMOTE_HOST_ID);
    expect(focusReports(local)).toHaveLength(2);
    expect(local.connections[2]?.requests.map(request => request.method)).toContain('client/focus');
    expect(focusReports(remote)).toEqual([]);
  });

  it('sends no focus report while the app offers no capability', async () => {
    const { local, manager, openWindow } = setUp({ offerNothing: true });
    manager.windowFocused(1);
    await openWindow(1, LOCAL_HOST_ID);
    manager.windowFocused(1);
    await settle();
    expect(focusReports(local)).toEqual([]);
  });

  it('connects to a 1.5 host and sends it no 1.6 method', async () => {
    const { local, manager, openWindow } = setUp({ localProtocol: { major: 1, minor: 5 } });
    await openWindow(1, LOCAL_HOST_ID);
    manager.windowFocused(1);
    await settle();

    expect(manager.list().find(entry => entry.hostId === LOCAL_HOST_ID)?.state.status).toBe('connected');
    expect(focusReports(local)).toEqual([]);
  });
});
