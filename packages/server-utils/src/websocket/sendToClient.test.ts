import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ send: vi.fn(), find: vi.fn(), deleteOne: vi.fn() }));
vi.mock('@aws-sdk/client-apigatewaymanagementapi', () => ({
  GoneException: class GoneException extends Error {
    name = 'GoneException';
  },
  PostToConnectionCommand: class PostToConnectionCommand {
    constructor(public input: unknown) {}
  },
  ApiGatewayManagementApiClient: class ApiGatewayManagementApiClient {
    send = mocks.send;
  },
}));
vi.mock('@bike4mind/database/models/social/ConnectionModel', () => ({
  Connection: { find: mocks.find, deleteOne: mocks.deleteOne },
}));
vi.mock('sst', () => ({ Resource: new Proxy({}, { get: () => ({ value: 'test', name: 'test' }) }) }));
vi.mock('../organizations/registerOrgAlertObserver', () => ({ registerOrgAlertObserver: vi.fn() }));

import { GoneException } from '@aws-sdk/client-apigatewaymanagementapi';
import { Logger } from '@bike4mind/observability';
import { sendToClient } from './utils';

describe('sendToClient - failed sends', () => {
  const warn = vi.spyOn(Logger, 'warn').mockImplementation(() => {});

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.find.mockResolvedValue([{ connectionId: 'c-1' }]);
  });

  it('warns with the reason and size of a rejected frame, not its content', async () => {
    mocks.send.mockRejectedValue(Object.assign(new Error('too big'), { name: 'PayloadTooLargeException' }));
    const frame = { action: 'heartbeat', note: 'MARKER' } as never;

    await sendToClient('user-1', 'https://ws.example.test', frame);

    expect(warn).toHaveBeenCalledExactlyOnceWith(expect.any(String), {
      reason: 'too_large',
      action: 'heartbeat',
      connectionId: 'c-1',
      frameBytes: Buffer.byteLength(JSON.stringify(frame)),
    });
    expect(mocks.deleteOne).not.toHaveBeenCalled();
  });

  it('cleans up a closed socket without warning', async () => {
    mocks.send.mockRejectedValue(new GoneException({ message: 'gone', $metadata: {} }));

    await sendToClient('user-1', 'https://ws.example.test', { action: 'heartbeat' } as never);

    expect(warn).not.toHaveBeenCalled();
    expect(mocks.deleteOne).toHaveBeenCalledWith({ connectionId: 'c-1' });
  });
});
