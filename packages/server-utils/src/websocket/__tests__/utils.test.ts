import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { ACCOUNT_DELETION_PENDING_CODE, ForbiddenError, UnauthorizedError } from '@bike4mind/common';
import { toApiKeyAuthError } from '../../auth/apiKeyAuthFailure';
import { ACCOUNT_DELETION_PENDING_MESSAGE } from '../../auth/deletionPendingGate';
import { InternalServerError } from '../../utils/errors';
import { Logger } from '@bike4mind/observability';
import { JsonWebTokenError, NotBeforeError, TokenExpiredError } from 'jsonwebtoken';
import type { Context } from 'aws-lambda';

const sendToClientMocks = vi.hoisted(() => ({
  find: vi.fn(),
  deleteOne: vi.fn(),
  send: vi.fn(),
}));

vi.mock('@bike4mind/database/models/social/ConnectionModel', () => ({
  Connection: { find: sendToClientMocks.find, deleteOne: sendToClientMocks.deleteOne },
}));

vi.mock('@aws-sdk/client-apigatewaymanagementapi', async importOriginal => ({
  ...(await importOriginal<typeof import('@aws-sdk/client-apigatewaymanagementapi')>()),
  ApiGatewayManagementApiClient: class {
    send = sendToClientMocks.send;
  },
}));

vi.mock('../../utils/config', () => ({
  Config: { STAGE: 'test', MONGODB_URI: 'mongodb://test' },
}));

import { GoneException } from '@aws-sdk/client-apigatewaymanagementapi';
import { sendToClient, withWebSocketContext } from '../utils';

const mockContext = { functionName: 'test-fn', awsRequestId: 'req-1', functionVersion: '1' } as Context;

describe('withWebSocketContext - auth-error detection', () => {
  it('returns 401 when the handler throws UnauthorizedError (the connect.ts rejection path)', async () => {
    const handler = withWebSocketContext(
      async () => {
        throw new UnauthorizedError('Session expired');
      },
      { skipDatabase: true }
    );

    const result = await handler({} as never, mockContext);

    expect(result.statusCode).toBe(401);
    expect(JSON.parse(result.body ?? '{}')).toEqual({ error: 'Unauthorized' });
  });

  it('returns 401 for a message whose text does not contain "unauthorized" - the bug this fixes', async () => {
    // Before the fix, isAuthError sniffed error.message for the substring "unauthorized".
    // connect.ts throws UnauthorizedError with caller-supplied messages like 'Session expired'
    // and 'User not found' that never contain it, so every WS auth rejection fell through to
    // the 200/zombie branch below. Detecting by type closes that gap regardless of message text.
    const handler = withWebSocketContext(
      async () => {
        throw new UnauthorizedError('User not found');
      },
      { skipDatabase: true }
    );

    const result = await handler({} as never, mockContext);

    expect(result.statusCode).toBe(401);
  });

  it('returns 401 for a raw TokenExpiredError (dataSubscribeRequest/dataUnsubscribeRequest call verifyToken with no local try/catch)', async () => {
    const handler = withWebSocketContext(
      async () => {
        throw new TokenExpiredError('jwt expired', new Date());
      },
      { skipDatabase: true }
    );

    const result = await handler({} as never, mockContext);

    expect(result.statusCode).toBe(401);
  });

  it('returns 401 for a raw JsonWebTokenError - a forged/invalid-signature token (matched via the base class)', async () => {
    // verifyToken re-throws the raw jwt error; an invalid signature is a JsonWebTokenError,
    // not a TokenExpiredError, so it must still be treated as an auth rejection (401), not a
    // transient 200/zombie.
    const handler = withWebSocketContext(
      async () => {
        throw new JsonWebTokenError('invalid signature');
      },
      { skipDatabase: true }
    );

    const result = await handler({} as never, mockContext);

    expect(result.statusCode).toBe(401);
  });

  it('returns 401 for a raw NotBeforeError - a not-yet-valid token (also a JsonWebTokenError subclass)', async () => {
    const handler = withWebSocketContext(
      async () => {
        throw new NotBeforeError('jwt not active', new Date());
      },
      { skipDatabase: true }
    );

    const result = await handler({} as never, mockContext);

    expect(result.statusCode).toBe(401);
  });

  it('returns 403 for a ForbiddenError - an authenticated session the server refuses by policy', async () => {
    // MFA enrollment owed and suspended accounts throw ForbiddenError. Answering 200 would let
    // $connect hand back a socket the handler already refused (and log a benign refusal as an
    // internal error); 403 denies the handshake and keeps the refusal in its own bucket.
    const handler = withWebSocketContext(
      async () => {
        throw new ForbiddenError('MFA enrollment required.');
      },
      { skipDatabase: true }
    );

    const result = await handler({} as never, mockContext);

    expect(result.statusCode).toBe(403);
    expect(JSON.parse(result.body ?? '{}')).toEqual({ error: 'Forbidden' });
  });

  it('keeps the deletion-pending code and date on the 403 so the client can show the cancel screen', async () => {
    const scheduledFor = '2026-12-01T00:00:00.000Z';
    const handler = withWebSocketContext(
      async () => {
        throw new ForbiddenError('An internal detail that must not reach the client.', {
          code: ACCOUNT_DELETION_PENDING_CODE,
          scheduledFor,
        });
      },
      { skipDatabase: true }
    );

    const result = await handler({} as never, mockContext);

    expect(result.statusCode).toBe(403);
    expect(JSON.parse(result.body ?? '{}')).toEqual({
      error: ACCOUNT_DELETION_PENDING_MESSAGE,
      code: ACCOUNT_DELETION_PENDING_CODE,
      scheduledFor,
    });
  });

  it('does not forward additionalInfo of any other ForbiddenError', async () => {
    const handler = withWebSocketContext(
      async () => {
        throw new ForbiddenError('Nope.', { code: 'SOMETHING_ELSE', secret: 'x' });
      },
      { skipDatabase: true }
    );

    const result = await handler({} as never, mockContext);

    expect(result.statusCode).toBe(403);
    expect(JSON.parse(result.body ?? '{}')).toEqual({ error: 'Forbidden' });
  });

  it('preserves 200 for a non-auth error, so an established connection is not dropped', async () => {
    const handler = withWebSocketContext(
      async () => {
        throw new Error('boom');
      },
      { skipDatabase: true }
    );

    const result = await handler({} as never, mockContext);

    expect(result.statusCode).toBe(200);
    expect(JSON.parse(result.body ?? '{}')).toEqual({ error: 'Internal server error' });
  });

  it('returns 503 with the fixed message when the API-key check lost the database', async () => {
    const networkError = Object.assign(new Error('connect ECONNREFUSED 10.0.0.1:27017'), { name: 'MongoNetworkError' });
    const handler = withWebSocketContext(
      async () => {
        throw toApiKeyAuthError(networkError);
      },
      { skipDatabase: true }
    );

    const result = await handler({} as never, mockContext);

    expect(result.statusCode).toBe(503);
    expect(JSON.parse(result.body ?? '{}')).toEqual({ error: 'Authentication temporarily unavailable' });
    expect(result.body).not.toContain('ECONNREFUSED');
    expect(result.body).not.toContain('10.0.0.1');
  });

  it('returns 500 when the API-key check failed for another infra reason', async () => {
    const handler = withWebSocketContext(
      async () => {
        throw new InternalServerError('Authentication failed');
      },
      { skipDatabase: true }
    );

    const result = await handler({} as never, mockContext);

    expect(result.statusCode).toBe(500);
    expect(JSON.parse(result.body ?? '{}')).toEqual({ error: 'Authentication failed' });
  });

  it('refuses with 503 when the database connection is lost outside the API-key check', async () => {
    const handler = withWebSocketContext(
      async () => {
        throw Object.assign(new Error('connect ECONNREFUSED 10.0.0.1:27017'), { name: 'MongoNetworkError' });
      },
      { skipDatabase: true }
    );

    const result = await handler({} as never, mockContext);

    expect(result.statusCode).toBe(503);
    expect(JSON.parse(result.body ?? '{}')).toEqual({ error: 'Service temporarily unavailable' });
  });

  it('still answers 200 for a plain Error', async () => {
    const handler = withWebSocketContext(
      async () => {
        throw new Error('x');
      },
      { skipDatabase: true }
    );

    const result = await handler({} as never, mockContext);

    expect(result.statusCode).toBe(200);
  });

  it('passes through the handler result unchanged on success', async () => {
    const handler = withWebSocketContext(async () => ({ statusCode: 200, body: 'ok' }), { skipDatabase: true });

    const result = await handler({} as never, mockContext);

    expect(result).toEqual({ statusCode: 200, body: 'ok' });
  });

  describe('log level', () => {
    // withWebSocketContext does `new Logger().withMetadata(...)`, and withMetadata returns a
    // fresh Logger, so the info/error calls resolve through Logger.prototype - spy there.
    let infoSpy: ReturnType<typeof vi.spyOn>;
    let errorSpy: ReturnType<typeof vi.spyOn>;

    beforeEach(() => {
      infoSpy = vi.spyOn(Logger.prototype, 'info').mockImplementation(() => {});
      errorSpy = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => {});
    });

    afterEach(() => {
      infoSpy.mockRestore();
      errorSpy.mockRestore();
    });

    it('logs an auth rejection at info, not error (stale-token clients are high-volume and benign)', async () => {
      const handler = withWebSocketContext(
        async () => {
          throw new UnauthorizedError('Session expired');
        },
        { skipDatabase: true }
      );

      await handler({} as never, mockContext);

      expect(infoSpy).toHaveBeenCalledTimes(1);
      expect(errorSpy).not.toHaveBeenCalled();
    });

    it('logs a policy refusal at info, not error (a refused session reports it once per subscription)', async () => {
      const handler = withWebSocketContext(
        async () => {
          throw new ForbiddenError('Account suspended.');
        },
        { skipDatabase: true }
      );

      await handler({} as never, mockContext);

      expect(infoSpy).toHaveBeenCalledTimes(1);
      expect(errorSpy).not.toHaveBeenCalled();
    });

    it('logs a genuine (non-auth) handler failure at error', async () => {
      const handler = withWebSocketContext(
        async () => {
          throw new Error('boom');
        },
        { skipDatabase: true }
      );

      await handler({} as never, mockContext);

      expect(errorSpy).toHaveBeenCalledTimes(1);
      expect(infoSpy).not.toHaveBeenCalled();
    });
  });
});

describe('sendToClient - which failed sends delete a connection row', () => {
  const message = { action: 'heartbeat' } as never;

  beforeEach(() => {
    sendToClientMocks.find.mockReset();
    sendToClientMocks.deleteOne.mockReset();
    sendToClientMocks.send.mockReset();
    sendToClientMocks.find.mockResolvedValue([{ connectionId: 'c-gone' }, { connectionId: 'c-flaky' }]);
    sendToClientMocks.deleteOne.mockResolvedValue({ deletedCount: 1 });
  });

  it('deletes the row of a gone socket and keeps the row of one that failed for another reason', async () => {
    sendToClientMocks.send
      .mockRejectedValueOnce(new GoneException({ message: 'gone', $metadata: {} }))
      .mockRejectedValueOnce(new Error('throttled'));

    await sendToClient('user-1', 'https://ws.example.com/test', message);

    expect(sendToClientMocks.deleteOne).toHaveBeenCalledTimes(1);
    expect(sendToClientMocks.deleteOne).toHaveBeenCalledWith({ connectionId: 'c-gone' });
  });

  it('deletes gone rows one at a time, and a failed delete does not stop the rest', async () => {
    sendToClientMocks.send.mockRejectedValue(new GoneException({ message: 'gone', $metadata: {} }));
    let inFlight = 0;
    let maxInFlight = 0;
    sendToClientMocks.deleteOne.mockImplementation(async ({ connectionId }: { connectionId: string }) => {
      maxInFlight = Math.max(maxInFlight, ++inFlight);
      await Promise.resolve();
      inFlight--;
      if (connectionId === 'c-gone') throw new Error('delete failed');
      return { deletedCount: 1 };
    });

    await sendToClient('user-1', 'https://ws.example.com/test', message);

    expect(sendToClientMocks.deleteOne.mock.calls).toEqual([
      [{ connectionId: 'c-gone' }],
      [{ connectionId: 'c-flaky' }],
    ]);
    expect(maxInFlight).toBe(1);
  });

  it('deletes nothing when every send succeeds', async () => {
    sendToClientMocks.send.mockResolvedValue({});

    await sendToClient('user-1', 'https://ws.example.com/test', message);

    expect(sendToClientMocks.deleteOne).not.toHaveBeenCalled();
  });
});

describe('sendToClient - key scope', () => {
  it('skips sockets opened with a key that does not receive user fanout', async () => {
    sendToClientMocks.find.mockReset();
    sendToClientMocks.send.mockReset();
    sendToClientMocks.find.mockResolvedValue([
      { connectionId: 'c-jwt', scopes: [] },
      { connectionId: 'c-generate-key', scopes: ['ai:generate'] },
      { connectionId: 'c-bridge-key', scopes: ['cc-bridge:connect'] },
      { connectionId: 'c-me-key', scopes: ['me:read'] },
    ]);
    sendToClientMocks.send.mockResolvedValue({});

    await sendToClient('user-1', 'https://ws.example.com/test', { action: 'heartbeat' } as never);

    const sentTo = sendToClientMocks.send.mock.calls.map(([command]) => command.input.ConnectionId);
    expect(sentTo).toEqual(['c-jwt', 'c-generate-key']);
  });
});
