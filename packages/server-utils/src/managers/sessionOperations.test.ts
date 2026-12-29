import { describe, it, expect, beforeEach, vi } from 'vitest';

// Mock state via vi.hoisted so it is initialized before the hoisted vi.mock factories run.
const { sideEffects, QuestMock, SessionMock, findAccessibleById } = vi.hoisted(() => ({
  sideEffects: {
    publishSummarizeSession: vi.fn().mockResolvedValue(undefined),
    publishContextSummarizeSession: vi.fn().mockResolvedValue(undefined),
  },
  QuestMock: {
    find: vi.fn(),
    findOne: vi.fn(),
    create: vi.fn(),
    findOneAndUpdate: vi.fn(),
  },
  SessionMock: {
    findOne: vi.fn(),
    updateOne: vi.fn().mockResolvedValue(undefined),
    where: vi.fn(),
  },
  findAccessibleById: vi.fn(),
}));

// ---- cross-module + side-effect boundaries ----
vi.mock('./sessionSideEffects', () => sideEffects);

vi.mock('@bike4mind/database/models/content/QuestModel', () => ({ Quest: QuestMock }));

vi.mock('@bike4mind/database/models/auth/SessionModel', () => ({
  Session: SessionMock,
  sessionRepository: { shareable: { findAccessibleById } },
}));

vi.mock('@bike4mind/common', async () => {
  const actual = await vi.importActual<typeof import('@bike4mind/common')>('@bike4mind/common');
  return {
    Permission: { update: 'update' },
    // @server/utils/errors re-exports NotFoundError from here, so it must be provided.
    NotFoundError: class NotFoundError extends Error {},
    // Real implementation: the redaction test below verifies the actual behavior, not a stub.
    redactChatMessageForViewer: actual.redactChatMessageForViewer,
    turnStopNow: actual.turnStopNow,
  };
});

vi.mock('@bike4mind/observability', () => ({
  Logger: { log: vi.fn(), info: vi.fn(), error: vi.fn() },
}));

vi.mock('@casl/mongoose', () => ({
  accessibleBy: () => ({ ofType: () => ({}) }),
}));

import {
  addMessageToSession,
  deleteMessageFromSession,
  requestStalledRetry,
  stopReply,
  summarizeSession,
  contextSummarizeSession,
  getMessagesFromSession,
} from './sessionOperations';
import { publishSummarizeSession, publishContextSummarizeSession } from './sessionSideEffects';
import type { Ability } from '../auth/ability';
import type { IChatHistoryItem } from '@bike4mind/common';

// Typed casts keep the intended types visible (and catch drift) without real Mongoose docs.
const mockAbility = (canResult: boolean): Ability =>
  ({ can: vi.fn().mockReturnValue(canResult) }) as unknown as Ability;
const mockMessage = (m: Partial<Omit<IChatHistoryItem, 'sessionId'>>): Omit<IChatHistoryItem, 'sessionId'> =>
  m as Omit<IChatHistoryItem, 'sessionId'>;

const ability = mockAbility(true);

describe('sessionOperations', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    SessionMock.updateOne.mockResolvedValue(undefined);
  });

  describe('getMessagesFromSession', () => {
    // A Mongoose Query mock: skip/limit/sort mutate-and-return-this, and the object itself is
    // awaitable (thenable), matching how the real code chains then `await`s the query.
    const chainableFind = (docs: unknown[]) => {
      const query = {
        skip: () => query,
        limit: () => query,
        sort: () => query,
        then: (resolve: (v: unknown[]) => void) => resolve(docs),
      };
      return query;
    };

    const questWithFunctionCalls = (returnValue: string) => ({
      toJSON: () => ({
        id: 'q1',
        promptMeta: {
          functionCalls: [{ name: 'web_search', parameters: {}, id: 'call_1', returnValue, success: true }],
        },
      }),
    });

    it('returns functionCalls untouched for the session owner', async () => {
      findAccessibleById.mockResolvedValueOnce({ userId: 'owner-1' });
      QuestMock.find.mockReturnValueOnce(chainableFind([questWithFunctionCalls('private tool output')]));

      const { data } = await getMessagesFromSession({ id: 'owner-1' } as never, 's1', undefined, { all: true });

      expect(JSON.stringify(data)).toContain('private tool output');
    });

    it('strips functionCalls[].returnValue for a non-owner viewer (shared-session read)', async () => {
      findAccessibleById.mockResolvedValueOnce({ userId: 'owner-1' });
      QuestMock.find.mockReturnValueOnce(chainableFind([questWithFunctionCalls('private tool output')]));

      const { data } = await getMessagesFromSession({ id: 'sharee-2' } as never, 's1', undefined, { all: true });

      expect(JSON.stringify(data)).not.toContain('private tool output');
      // name/id/success must survive - only returnValue/error are owner-only.
      expect(JSON.stringify(data)).toContain('web_search');
      expect(JSON.stringify(data)).toContain('call_1');
    });

    const questWithPendingAction = () => ({
      toJSON: () => ({ id: 'q1', pendingAction: { tool: 'send_email', params: { to: 'x' }, ts: 1 } }),
    });

    it('keeps pendingAction for the session owner', async () => {
      findAccessibleById.mockResolvedValueOnce({ userId: 'owner-1' });
      QuestMock.find.mockReturnValueOnce(chainableFind([questWithPendingAction()]));

      const { data } = await getMessagesFromSession({ id: 'owner-1' } as never, 's1', undefined, { all: true });

      expect(data[0].pendingAction).toEqual({ tool: 'send_email', params: { to: 'x' }, ts: 1 });
    });

    it('withholds pendingAction from a non-owner viewer', async () => {
      findAccessibleById.mockResolvedValueOnce({ userId: 'owner-1' });
      QuestMock.find.mockReturnValueOnce(chainableFind([questWithPendingAction()]));

      const { data } = await getMessagesFromSession({ id: 'sharee-2' } as never, 's1', undefined, { all: true });

      expect(data[0].pendingAction).toBeUndefined();
      expect(JSON.stringify(data)).not.toContain('send_email');
    });

    it('throws NotFoundError when the session is not accessible', async () => {
      findAccessibleById.mockResolvedValueOnce(null);
      await expect(getMessagesFromSession({ id: 'u1' } as never, 's1')).rejects.toThrow('Session not found');
    });

    const quests = (count: number) => Array.from({ length: count }, (_, i) => ({ toJSON: () => ({ id: `q${i}` }) }));

    it('returns every message and no hasMore when all is set, even at the default page size plus one', async () => {
      findAccessibleById.mockResolvedValueOnce({ userId: 'owner-1' });
      QuestMock.find.mockReturnValueOnce(chainableFind(quests(11)));

      const { data, hasMore } = await getMessagesFromSession({ id: 'owner-1' } as never, 's1', undefined, {
        all: true,
      });

      expect(data).toHaveLength(11);
      expect(hasMore).toBe(false);
    });

    it('trims the lookahead document and reports hasMore when a page is full and more remain', async () => {
      findAccessibleById.mockResolvedValueOnce({ userId: 'owner-1' });
      QuestMock.find.mockReturnValueOnce(chainableFind(quests(11)));

      const { data, hasMore } = await getMessagesFromSession({ id: 'owner-1' } as never, 's1');

      expect(data).toHaveLength(10);
      expect(hasMore).toBe(true);
    });

    it('reports no hasMore when a page holds exactly the page size', async () => {
      findAccessibleById.mockResolvedValueOnce({ userId: 'owner-1' });
      QuestMock.find.mockReturnValueOnce(chainableFind(quests(10)));

      const { data, hasMore } = await getMessagesFromSession({ id: 'owner-1' } as never, 's1');

      expect(data).toHaveLength(10);
      expect(hasMore).toBe(false);
    });
  });

  describe('addMessageToSession', () => {
    it('throws NotFoundError when the session is not accessible', async () => {
      SessionMock.findOne.mockResolvedValueOnce(null);
      await expect(addMessageToSession('u1', 's1', mockMessage({ prompt: 'hi' }), ability)).rejects.toThrow(
        'Session not found'
      );
      expect(QuestMock.create).not.toHaveBeenCalled();
    });

    it('creates the quest and bumps the session timestamp', async () => {
      SessionMock.findOne.mockResolvedValueOnce({ id: 's1', lastUpdated: new Date(0) });
      QuestMock.create.mockResolvedValueOnce({ id: 'q1' });

      const result = await addMessageToSession('u1', 's1', mockMessage({ prompt: 'hi' }), ability);

      expect(QuestMock.create).toHaveBeenCalledWith({ prompt: 'hi', sessionId: 's1' });
      expect(SessionMock.updateOne).toHaveBeenCalledTimes(1);
      expect(result).toEqual({ id: 'q1' });
    });
  });

  describe('deleteMessageFromSession', () => {
    it('throws when the session is not accessible', async () => {
      SessionMock.findOne.mockResolvedValueOnce(null);
      await expect(deleteMessageFromSession('u1', 's1', 'm1', ability)).rejects.toThrow('Session not found');
    });

    it('soft-deletes the message via deletedAt', async () => {
      SessionMock.findOne.mockResolvedValueOnce({ id: 's1' });
      QuestMock.findOneAndUpdate.mockResolvedValueOnce({ id: 'm1', deletedAt: new Date() });

      await deleteMessageFromSession('u1', 's1', 'm1', ability);

      expect(QuestMock.findOneAndUpdate).toHaveBeenCalledWith(
        { _id: 'm1', sessionId: 's1' },
        { $set: { deletedAt: expect.any(Date) } }
      );
    });
  });

  describe('requestStalledRetry', () => {
    it('flags only a running quest of that session', async () => {
      SessionMock.findOne.mockResolvedValueOnce({ id: 's1' });
      QuestMock.findOneAndUpdate.mockResolvedValueOnce({ id: 'q9' });

      expect(await requestStalledRetry('s1', ability, 'q9')).toBe(true);
      expect(QuestMock.findOneAndUpdate).toHaveBeenCalledWith(
        { _id: 'q9', sessionId: 's1', status: 'running' },
        { retryRequestedAt: expect.any(Date) },
        { timestamps: false, runValidators: true }
      );
    });

    it('reports a turn that is already over', async () => {
      SessionMock.findOne.mockResolvedValueOnce({ id: 's1' });
      QuestMock.findOneAndUpdate.mockResolvedValueOnce(null);
      expect(await requestStalledRetry('s1', ability, 'q9')).toBe(false);
    });

    it('writes nothing for a caller who cannot update the session', async () => {
      SessionMock.findOne.mockResolvedValueOnce(null);
      await expect(requestStalledRetry('s1', ability, 'q9')).rejects.toThrow('Session not found');
      expect(QuestMock.findOneAndUpdate).not.toHaveBeenCalled();
    });
  });

  describe('stopReply', () => {
    it('marks the latest quest as stopped', async () => {
      QuestMock.findOne.mockReturnValueOnce({ sort: vi.fn().mockResolvedValue({ id: 'q9', status: 'running' }) });
      SessionMock.findOne.mockResolvedValueOnce({ id: 's1' });
      QuestMock.findOneAndUpdate.mockResolvedValueOnce({ id: 'q9', status: 'stopped' });

      const result = await stopReply('s1', ability);

      expect(QuestMock.findOneAndUpdate).toHaveBeenCalledWith(
        { _id: 'q9', status: { $nin: ['done', 'stopped'] } },
        { status: 'stopped', turnStop: { cause: 'user_stop', at: expect.any(Date) } },
        { returnDocument: 'after' }
      );
      expect(result).toMatchObject({ status: 'stopped' });
    });

    it('leaves a quest that already finished untouched', async () => {
      QuestMock.findOne.mockReturnValueOnce({ sort: vi.fn().mockResolvedValue({ id: 'q9', status: 'done' }) });
      SessionMock.findOne.mockResolvedValueOnce({ id: 's1' });

      const result = await stopReply('s1', ability);

      expect(QuestMock.findOneAndUpdate).not.toHaveBeenCalled();
      expect(result).toMatchObject({ status: 'done' });
    });

    it('returns the quest as read when it finishes between the read and the guarded write', async () => {
      QuestMock.findOne.mockReturnValueOnce({ sort: vi.fn().mockResolvedValue({ id: 'q9', status: 'running' }) });
      SessionMock.findOne.mockResolvedValueOnce({ id: 's1' });
      QuestMock.findOneAndUpdate.mockResolvedValueOnce(null);

      const result = await stopReply('s1', ability);

      expect(result).toMatchObject({ id: 'q9', status: 'running' });
    });

    it('is a no-op update when the latest quest is already stopped', async () => {
      QuestMock.findOne.mockReturnValueOnce({ sort: vi.fn().mockResolvedValue({ id: 'q9', status: 'stopped' }) });
      SessionMock.findOne.mockResolvedValueOnce({ id: 's1' });

      const result = await stopReply('s1', ability);

      expect(QuestMock.findOneAndUpdate).not.toHaveBeenCalled();
      expect(result).toMatchObject({ status: 'stopped' });
    });

    it('throws when there is no active quest', async () => {
      QuestMock.findOne.mockReturnValueOnce({ sort: vi.fn().mockResolvedValue(null) });
      SessionMock.findOne.mockResolvedValueOnce({ id: 's1' });
      await expect(stopReply('s1', ability)).rejects.toThrow('No active quest found');
    });

    it('stops the given quest, not the latest one, when questId is passed', async () => {
      QuestMock.findOne.mockResolvedValueOnce({ id: 'q5', status: 'running' });
      SessionMock.findOne.mockResolvedValueOnce({ id: 's1' });
      QuestMock.findOneAndUpdate.mockResolvedValueOnce({ id: 'q5', status: 'stopped' });

      const result = await stopReply('s1', ability, 'q5');

      expect(QuestMock.findOne).toHaveBeenCalledWith({ _id: 'q5', sessionId: 's1' });
      expect(QuestMock.findOneAndUpdate).toHaveBeenCalledWith(
        { _id: 'q5', status: { $nin: ['done', 'stopped'] } },
        { status: 'stopped', turnStop: { cause: 'user_stop', at: expect.any(Date) } },
        { returnDocument: 'after' }
      );
      expect(result).toMatchObject({ id: 'q5', status: 'stopped' });
    });

    it('records an API stop as such', async () => {
      QuestMock.findOne.mockResolvedValueOnce({ id: 'q5', status: 'running' });
      SessionMock.findOne.mockResolvedValueOnce({ id: 's1' });
      QuestMock.findOneAndUpdate.mockResolvedValueOnce({ id: 'q5', status: 'stopped' });

      await stopReply('s1', ability, 'q5', 'api_stop');

      expect(QuestMock.findOneAndUpdate.mock.lastCall?.[1]).toMatchObject({ turnStop: { cause: 'api_stop' } });
    });

    it('leaves a targeted quest that already finished untouched', async () => {
      QuestMock.findOne.mockResolvedValueOnce({ id: 'q5', status: 'done' });
      SessionMock.findOne.mockResolvedValueOnce({ id: 's1' });

      const result = await stopReply('s1', ability, 'q5');

      expect(QuestMock.findOneAndUpdate).not.toHaveBeenCalled();
      expect(result).toMatchObject({ status: 'done' });
    });

    it('throws when the targeted quest is not in the session', async () => {
      QuestMock.findOne.mockResolvedValueOnce(null);
      SessionMock.findOne.mockResolvedValueOnce({ id: 's1' });
      await expect(stopReply('s1', ability, 'q5')).rejects.toThrow('No active quest found');
    });
  });

  describe('summarization triggers', () => {
    it('summarizeSession delegates to publishSummarizeSession', async () => {
      await summarizeSession('s1', 'manual', 'sharee-1');
      expect(publishSummarizeSession).toHaveBeenCalledWith('s1', 'manual', 'sharee-1');
    });

    it('contextSummarizeSession delegates to publishContextSummarizeSession', async () => {
      await contextSummarizeSession('s1', 'quest-9');
      expect(publishContextSummarizeSession).toHaveBeenCalledWith('s1', 'quest-9');
    });
  });
});
