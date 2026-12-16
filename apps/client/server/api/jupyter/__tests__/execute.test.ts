import { describe, it, expect, vi, beforeEach, Mock } from 'vitest';

// Hoisted so the `vi.mock('crypto')` factory below and the assertions further down read the
// SAME id: the two used to disagree (a fixed id mocked in, a real-UUID regex asserted out) and
// only passed because the crypto mock did not take effect under this package's old
// jsdom-everywhere test environment. It does under `node`, so the disagreement is now visible.
const { MOCK_REQUEST_ID } = vi.hoisted(() => ({ MOCK_REQUEST_ID: 'test-uuid-1234' }));

// Mock dependencies BEFORE importing
vi.mock('@server/middlewares/baseApi', () => ({
  baseApi: vi.fn(() => ({
    post: vi.fn((handler: (req: unknown, res: unknown) => Promise<unknown>) => handler),
  })),
}));

vi.mock('sst', () => ({
  Resource: {
    websocket: {
      managementEndpoint: 'https://ws.example.com/dev',
    },
  },
}));

vi.mock('@bike4mind/server-utils/websocket/utils', () => ({
  sendToConnection: vi.fn(),
}));

vi.mock('@bike4mind/database/social', () => ({
  Connection: {
    find: vi.fn(),
    deleteOne: vi.fn().mockResolvedValue({}),
  },
}));

vi.mock('@bike4mind/database/content', () => ({
  Quest: {
    findOneAndUpdate: vi.fn(),
  },
}));

vi.mock('crypto', async importOriginal => {
  const actual = await importOriginal<typeof import('crypto')>();
  return {
    ...actual,
    randomUUID: vi.fn(() => MOCK_REQUEST_ID),
  };
});

import { sendToConnection } from '@bike4mind/server-utils/websocket/utils';
import { Connection } from '@bike4mind/database/social';
import { Quest } from '@bike4mind/database/content';

describe('/api/jupyter/execute', () => {
  let mockReq: {
    body: Record<string, unknown>;
    user: { id: string } | null;
    logger: Record<string, Mock>;
  };
  let mockRes: {
    status: Mock;
    json: Mock;
  };

  const validNotebook = JSON.stringify({
    nbformat: 4,
    nbformat_minor: 5,
    cells: [
      { cell_type: 'code', source: 'print("hello")', metadata: {} },
      { cell_type: 'markdown', source: '# Title', metadata: {} },
    ],
    metadata: {},
  });

  beforeEach(() => {
    vi.clearAllMocks();

    mockReq = {
      body: {},
      user: { id: 'user-123' },
      logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn() },
    };

    mockRes = {
      status: vi.fn().mockReturnThis(),
      json: vi.fn(),
    };
  });

  describe('validation', () => {
    it('should return 400 if notebookJson is missing', async () => {
      mockReq.body = {
        sessionId: 'session-123',
      };

      // Import the handler dynamically to get fresh mocks
      const { default: handler } = await import('@client/pages/api/jupyter/execute');
      await handler(mockReq as any, mockRes as any);

      expect(mockRes.status).toHaveBeenCalledWith(400);
      expect(mockRes.json).toHaveBeenCalledWith(
        expect.objectContaining({
          error: 'Invalid request body',
        })
      );
    });

    it('should return 400 if sessionId is missing', async () => {
      mockReq.body = {
        notebookJson: validNotebook,
      };

      const { default: handler } = await import('@client/pages/api/jupyter/execute');
      await handler(mockReq as any, mockRes as any);

      expect(mockRes.status).toHaveBeenCalledWith(400);
      expect(mockRes.json).toHaveBeenCalledWith(
        expect.objectContaining({
          error: 'Invalid request body',
        })
      );
    });

    it('should return 400 if notebookJson is not valid JSON', async () => {
      mockReq.body = {
        notebookJson: 'not valid json {{{',
        sessionId: 'session-123',
      };

      const { default: handler } = await import('@client/pages/api/jupyter/execute');
      await handler(mockReq as any, mockRes as any);

      expect(mockRes.status).toHaveBeenCalledWith(400);
      expect(mockRes.json).toHaveBeenCalledWith(
        expect.objectContaining({
          error: 'Invalid notebook JSON',
        })
      );
    });

    it('should return 400 if notebook has no cells array', async () => {
      mockReq.body = {
        notebookJson: JSON.stringify({ nbformat: 4 }),
        sessionId: 'session-123',
      };

      const { default: handler } = await import('@client/pages/api/jupyter/execute');
      await handler(mockReq as any, mockRes as any);

      expect(mockRes.status).toHaveBeenCalledWith(400);
      expect(mockRes.json).toHaveBeenCalledWith(
        expect.objectContaining({
          error: 'Invalid notebook JSON: missing cells array',
        })
      );
    });
  });

  describe('connection handling', () => {
    it('should return 503 if no CLI connections available', async () => {
      mockReq.body = {
        notebookJson: validNotebook,
        sessionId: 'session-123',
      };

      (Connection.find as Mock).mockResolvedValue([]);

      const { default: handler } = await import('@client/pages/api/jupyter/execute');
      await handler(mockReq as any, mockRes as any);

      expect(mockRes.status).toHaveBeenCalledWith(503);
      expect(mockRes.json).toHaveBeenCalledWith(
        expect.objectContaining({
          error: 'No CLI connections available',
          hint: expect.stringContaining('Start the B4M CLI'),
        })
      );
    });
  });

  describe('successful execution', () => {
    beforeEach(() => {
      (Connection.find as Mock).mockResolvedValue([
        { connectionId: 'conn-1', userId: 'user-123', source: 'cli' },
        { connectionId: 'conn-2', userId: 'user-123', source: 'cli' },
      ]);
      (sendToConnection as Mock).mockResolvedValue(undefined);
      // findOneAndUpdate returns the updated document (or null if not found)
      (Quest.findOneAndUpdate as Mock).mockResolvedValue({ _id: '507f1f77bcf86cd799439041' });
    });

    it('should send keep_command to first CLI connection and return success', async () => {
      mockReq.body = {
        notebookJson: validNotebook,
        sessionId: 'session-123',
      };

      const { default: handler } = await import('@client/pages/api/jupyter/execute');
      await handler(mockReq as any, mockRes as any);

      // Should send to the first CLI connection only (not broadcast to all)
      expect(sendToConnection).toHaveBeenCalledWith(
        'conn-1', // First CLI connection ID
        'https://ws.example.com/dev',
        expect.objectContaining({
          action: 'keep_command',
          commandType: 'jupyter_execute_notebook',
          params: expect.objectContaining({
            notebookJson: validNotebook,
            sessionId: 'session-123',
            kernelName: 'python3',
          }),
          requestId: MOCK_REQUEST_ID,
        })
      );

      expect(mockRes.json).toHaveBeenCalledWith(
        expect.objectContaining({
          // Same id as the command above: the handler must hand the caller back the id it
          // actually dispatched, or the client polls for a request that does not exist.
          requestId: MOCK_REQUEST_ID,
          sent: true,
          sessionId: 'session-123',
          connections: 2,
        })
      );
    });

    it('should update Quest with initial notebook state when questId provided', async () => {
      mockReq.body = {
        notebookJson: validNotebook,
        sessionId: 'session-123',
        questId: '507f1f77bcf86cd799439041',
      };

      const { default: handler } = await import('@client/pages/api/jupyter/execute');
      await handler(mockReq as any, mockRes as any);

      // Ownership predicate is `promptMeta.session.userId` - the Quest schema declares no
      // top-level `userId`, so the filter this used to assert could never match a real document
      // and the route 403'd every caller. The mock made it look correct.
      expect(Quest.findOneAndUpdate).toHaveBeenCalledWith(
        { _id: '507f1f77bcf86cd799439041', 'promptMeta.session.userId': 'user-123' },
        expect.objectContaining({
          $set: expect.objectContaining({
            'jupyterNotebook.status': 'executing',
            'jupyterNotebook.kernelName': 'python3',
            'jupyterNotebook.cellCount': 1, // Only non-empty code cells count
            'jupyterNotebook.executedCells': 0,
          }),
        }),
        { returnDocument: 'after' }
      );
    });

    it('should use custom kernelName and timeoutPerCell when provided', async () => {
      mockReq.body = {
        notebookJson: validNotebook,
        sessionId: 'session-123',
        kernelName: 'julia-1.9',
        timeoutPerCell: 60000,
      };

      const { default: handler } = await import('@client/pages/api/jupyter/execute');
      await handler(mockReq as any, mockRes as any);

      expect(sendToConnection).toHaveBeenCalledWith(
        'conn-1',
        'https://ws.example.com/dev',
        expect.objectContaining({
          params: expect.objectContaining({
            kernelName: 'julia-1.9',
            timeoutPerCell: 60000,
          }),
        })
      );
    });
  });

  describe('error handling', () => {
    it('should return 502 if sendToConnection fails', async () => {
      mockReq.body = {
        notebookJson: validNotebook,
        sessionId: 'session-123',
      };

      (Connection.find as Mock).mockResolvedValue([{ connectionId: 'conn-1', source: 'cli' }]);
      (sendToConnection as Mock).mockRejectedValue(new Error('WebSocket connection failed'));

      const { default: handler } = await import('@client/pages/api/jupyter/execute');
      await handler(mockReq as any, mockRes as any);

      expect(mockRes.status).toHaveBeenCalledWith(502);
      expect(mockRes.json).toHaveBeenCalledWith(
        expect.objectContaining({
          error: 'Failed to send command to CLI',
          details: 'WebSocket connection failed',
        })
      );
    });

    it('should continue execution even if Quest update fails', async () => {
      mockReq.body = {
        notebookJson: validNotebook,
        sessionId: 'session-123',
        questId: '507f1f77bcf86cd799439041',
      };

      (Connection.find as Mock).mockResolvedValue([{ connectionId: 'conn-1', source: 'cli' }]);
      (Quest.findOneAndUpdate as Mock).mockRejectedValue(new Error('DB error'));
      (sendToConnection as Mock).mockResolvedValue(undefined);

      const { default: handler } = await import('@client/pages/api/jupyter/execute');
      await handler(mockReq as any, mockRes as any);

      // Should still succeed despite Quest update failure
      expect(mockRes.json).toHaveBeenCalledWith(
        expect.objectContaining({
          sent: true,
        })
      );
    });
  });
});
