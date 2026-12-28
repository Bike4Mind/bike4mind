import { GoneException } from '@aws-sdk/client-apigatewaymanagementapi';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ sendToConnection: vi.fn() }));
vi.mock('./utils', () => ({ sendToConnection: mocks.sendToConnection }));

import { ClientMessageSender } from './ClientMessageSender';
import { WS_MAX_FRAME_BYTES } from './deliveryFailure';

describe('ClientMessageSender - failed sends', () => {
  const findByUserId = vi.fn();
  const deleteByConnectionId = vi.fn();
  const logger = { info: vi.fn(), log: vi.fn(), warn: vi.fn(), error: vi.fn() };

  beforeEach(() => {
    vi.clearAllMocks();
    findByUserId.mockResolvedValue([{ connectionId: 'c-gone' }, { connectionId: 'c-flaky' }]);
    deleteByConnectionId.mockResolvedValue(undefined);
  });

  it('deletes only the connection whose socket is gone', async () => {
    mocks.sendToConnection
      .mockRejectedValueOnce(new GoneException({ message: 'gone', $metadata: {} }))
      .mockRejectedValueOnce(new Error('throttled'));
    const sender = new ClientMessageSender({ connections: { findByUserId, deleteByConnectionId } }, logger as never);

    await sender.sendToClient('user-1', 'https://ws.example.com/test', { action: 'heartbeat' } as never);

    expect(deleteByConnectionId).toHaveBeenCalledTimes(1);
    expect(deleteByConnectionId).toHaveBeenCalledWith('c-gone');
  });

  it('reports each failure and warns once per reply, with the size but not the text', async () => {
    const tooLarge = Object.assign(new Error('MARKER'), { name: 'PayloadTooLargeException' });
    mocks.sendToConnection.mockImplementation(async (id: string) => {
      if (id === 'c-flaky') throw tooLarge;
    });
    const sender = new ClientMessageSender({ connections: { findByUserId, deleteByConnectionId } }, logger as never);
    const frame = { action: 'streamed_chat_completion', quest: { id: 'quest-1', reply: 'MARKER' } } as never;

    const delivery = await sender.sendToClient('user-1', 'https://ws.example.com/test', frame);
    await sender.sendToClient('user-1', 'https://ws.example.com/test', frame);

    expect(delivery).toEqual({ connections: 2, delivered: 1, failures: ['too_large'] });
    expect(logger.warn).toHaveBeenCalledExactlyOnceWith(expect.any(String), {
      reason: 'too_large',
      action: 'streamed_chat_completion',
      questId: 'quest-1',
      connectionId: 'c-flaky',
      frameBytes: Buffer.byteLength(JSON.stringify(frame)),
    });
    expect(JSON.stringify(logger.warn.mock.calls)).not.toContain('MARKER');
  });
});

describe('ClientMessageSender - key scope', () => {
  const logger = { info: vi.fn(), log: vi.fn(), warn: vi.fn(), error: vi.fn() };

  beforeEach(() => vi.clearAllMocks());

  it('skips sockets opened with a key that does not receive user fanout', async () => {
    const findByUserId = vi
      .fn()
      .mockResolvedValue([
        { connectionId: 'c-jwt' },
        { connectionId: 'c-chat-key', scopes: ['ai:chat'] },
        { connectionId: 'c-bridge-key', scopes: ['cc-bridge:connect'] },
        { connectionId: 'c-read-key', scopes: ['notebooks:read'] },
      ]);
    mocks.sendToConnection.mockResolvedValue(undefined);
    const sender = new ClientMessageSender(
      { connections: { findByUserId, deleteByConnectionId: vi.fn() } },
      logger as never
    );

    await sender.sendToClient('user-1', 'https://ws.example.com/test', { action: 'heartbeat' } as never);

    expect(mocks.sendToConnection.mock.calls.map(([id]) => id)).toEqual(['c-jwt', 'c-chat-key']);
  });
});

describe('ClientMessageSender - frames over the socket size limit', () => {
  const logger = { info: vi.fn(), log: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const long = 'x'.repeat(WS_MAX_FRAME_BYTES);
  const quest = {
    id: 'q1',
    sessionId: 's1',
    type: 'message',
    status: 'done',
    creditsUsed: 4,
    updatedAt: new Date(0),
    replies: ['Hi'],
  };

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.sendToConnection.mockResolvedValue(undefined);
  });

  const sentFor = async (frame: Record<string, unknown>) => {
    const db = {
      connections: {
        findByUserId: vi.fn().mockResolvedValue([{ connectionId: 'c1' }]),
        deleteByConnectionId: vi.fn(),
      },
    };
    const action = { action: 'streamed_chat_completion', statusMessage: '', ...frame };
    const delivery = await new ClientMessageSender(db, logger as never).sendToClient(
      'u',
      'https://ws',
      action as never
    );
    expect(delivery).toEqual({ connections: 1, delivered: 1, failures: [] });
    const sent = mocks.sendToConnection.mock.calls[0][2];
    expect(Buffer.byteLength(JSON.stringify(sent))).toBeLessThanOrEqual(WS_MAX_FRAME_BYTES);
    return { action, sent };
  };

  it('leaves a frame that fits untouched', async () => {
    const { action, sent } = await sentFor({ quest: { ...quest, prompt: 'Hello' } });
    expect(sent).toBe(action);
  });

  it('drops only the prompt when that is enough', async () => {
    const { sent } = await sentFor({ quest: { ...quest, prompt: long } });
    expect(sent.quest).toEqual(quest);
    expect(sent).not.toHaveProperty('contentOmitted');
  });

  it('sends the state of a long reply and says its content was left out', async () => {
    const pendingAction = { tool: 't', params: {}, ts: 1 };
    const { sent } = await sentFor({ quest: { ...quest, replies: [long], pendingAction } });
    const { replies: _replies, ...state } = quest;
    expect(sent).toEqual({
      action: 'streamed_chat_completion',
      statusMessage: '',
      contentOmitted: true,
      quest: { ...state, pendingAction },
    });
  });

  it('measures bytes, not characters', async () => {
    const { sent } = await sentFor({ quest: { ...quest, replies: ['\u00e9'.repeat(WS_MAX_FRAME_BYTES * 0.6)] } });
    expect(sent.contentOmitted).toBe(true);
  });

  it('drops an oversized pending action too, so the turn still settles', async () => {
    const pendingAction = { tool: 't', params: { body: long }, ts: 1 };
    const { sent } = await sentFor({ quest: { ...quest, pendingAction } });
    expect(sent.quest).toMatchObject({ id: 'q1', sessionId: 's1', status: 'done' });
    expect(sent.quest).not.toHaveProperty('pendingAction');
  });
});
