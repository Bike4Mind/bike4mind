import { beforeEach, describe, expect, it, vi } from 'vitest';
import { QueryClient } from '@tanstack/react-query';
import type { IChatHistoryItemDocument } from '@bike4mind/common';
import {
  swapOptimisticPromptBubbleId,
  createOptimisticPromptBubble,
  appendReplyToLatestOptimisticBubble,
  addGenerationJobsToRunBubble,
  setPendingActionOnRunBubble,
  buildOptimisticQuest,
  createOptimisticQuest,
  updateOptimisticQuest,
} from './llm';
import { updateSingleQueryDataFast } from './react-query';
import { useStreamingState } from '../hooks/useStreamingState';

const sessionId = 'sess_abc';
const queryKey = ['quests', 'session', sessionId];

function makeQuest(overrides: Partial<IChatHistoryItemDocument>): IChatHistoryItemDocument {
  return {
    id: 'placeholder',
    sessionId,
    type: 'message',
    prompt: 'hello',
    replies: [],
    images: [],
    status: 'done',
    timestamp: new Date(),
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  };
}

function seedQueryClient(quests: IChatHistoryItemDocument[]): QueryClient {
  const qc = new QueryClient();
  qc.setQueryData(queryKey, {
    pages: [{ data: quests, hasMore: false }],
    pageParams: [{ page: 1 }],
  });
  return qc;
}

function readQuests(qc: QueryClient): IChatHistoryItemDocument[] {
  const data = qc.getQueryData(queryKey) as { pages: Array<{ data: IChatHistoryItemDocument[] }> } | undefined;
  return data?.pages.flatMap(p => p.data) ?? [];
}

// The AutoRouteBadge reads messageData.routingSource. To render live (not only
// after a reload), the optimistic bubble must carry the source at dispatch, and
// it must survive the reply-append patch on completion.
describe('createOptimisticPromptBubble routingSource (live badge)', () => {
  it('stamps routingSource onto the optimistic bubble when provided', () => {
    const qc = seedQueryClient([]);
    createOptimisticPromptBubble(qc, sessionId, 'analyze and compare the 2020 data', 'complexity');
    const quests = readQuests(qc);
    expect(quests).toHaveLength(1);
    expect(quests[0].routingSource).toBe('complexity');
    expect(quests[0]).toMatchObject({ _optimistic: true });
  });

  it('omits routingSource for a normal (quest_processor) send', () => {
    const qc = seedQueryClient([]);
    createOptimisticPromptBubble(qc, sessionId, 'hi');
    expect(readQuests(qc)[0].routingSource).toBeUndefined();
  });

  it('preserves routingSource when the reply is appended on completion (badge stays live)', () => {
    const qc = seedQueryClient([]);
    createOptimisticPromptBubble(qc, sessionId, 'analyze and compare the 2020 data', 'complexity');
    appendReplyToLatestOptimisticBubble(qc, sessionId, 'the answer', 'exec_1');
    const quest = readQuests(qc)[0];
    expect(quest.routingSource).toBe('complexity');
    expect(quest.replies).toEqual(['the answer']);
  });
});

// MessageContent fetches a sent message's attachment chips by quest id, gated on
// messageData.fabFileIds. The agent bubble must carry the ids from dispatch and keep
// them through the re-id, or the chip never fetches once the bubble has a real id.
describe('createOptimisticPromptBubble attachments (chip)', () => {
  it('stamps the message attachments onto the optimistic bubble', () => {
    const qc = seedQueryClient([]);
    createOptimisticPromptBubble(qc, sessionId, 'summarize this csv', 'complexity', ['file-csv']);
    expect(readQuests(qc)[0].fabFileIds).toEqual(['file-csv']);
  });

  it('keeps the attachments when the bubble is re-keyed to the real quest id', () => {
    const qc = seedQueryClient([]);
    createOptimisticPromptBubble(qc, sessionId, 'summarize this csv', 'complexity', ['file-csv']);
    swapOptimisticPromptBubbleId(qc, sessionId, 'real_quest_id');
    expect(readQuests(qc)[0]).toMatchObject({ id: 'real_quest_id', fabFileIds: ['file-csv'] });
  });

  it('omits fabFileIds when the send has no attachments', () => {
    const qc = seedQueryClient([]);
    createOptimisticPromptBubble(qc, sessionId, 'hi', undefined, []);
    expect(readQuests(qc)[0].fabFileIds).toBeUndefined();
  });
});

// The credits chip reads messageData.creditsUsed. On agent completion the
// value must ride the reply-append patch so the chip renders in-session,
// not only after the change-stream Quest replaces the optimistic bubble.
describe('appendReplyToLatestOptimisticBubble creditsUsed (live chip)', () => {
  it('patches creditsUsed onto the completed bubble when provided', () => {
    const qc = seedQueryClient([makeQuest({ id: 'optimistic-quest-1', replies: [] })]);
    appendReplyToLatestOptimisticBubble(qc, sessionId, 'the answer', 'exec_1', undefined, 42);
    expect(readQuests(qc)[0].creditsUsed).toBe(42);
  });

  it('patches a zero total (genuinely free run) rather than dropping it', () => {
    const qc = seedQueryClient([makeQuest({ id: 'optimistic-quest-1', replies: [] })]);
    appendReplyToLatestOptimisticBubble(qc, sessionId, 'the answer', 'exec_1', undefined, 0);
    expect(readQuests(qc)[0].creditsUsed).toBe(0);
  });

  it('leaves creditsUsed unset when no total is provided', () => {
    const qc = seedQueryClient([makeQuest({ id: 'optimistic-quest-1', replies: [] })]);
    appendReplyToLatestOptimisticBubble(qc, sessionId, 'the answer', 'exec_1');
    expect(readQuests(qc)[0].creditsUsed).toBeUndefined();
  });

  it.each(['before', 'after'])('lets the persisted document win when an insert arrives %s the id swap', order => {
    const qc = seedQueryClient([]);
    createOptimisticPromptBubble(qc, sessionId, 'do the thing');
    const serverInsert = makeQuest({
      id: 'real_quest_id',
      updatedAt: new Date('2025-01-01'),
      prompt: 'do the thing',
    });

    if (order === 'before') {
      updateSingleQueryDataFast(qc, queryKey, 'write', serverInsert, { keysAllowedToCreate: [queryKey] });
    }
    swapOptimisticPromptBubbleId(qc, sessionId, 'real_quest_id');
    if (order === 'after') {
      updateSingleQueryDataFast(qc, queryKey, 'write', serverInsert, { keysAllowedToCreate: [queryKey] });
    }
    appendReplyToLatestOptimisticBubble(qc, sessionId, 'client reply', 'exec_1');
    updateSingleQueryDataFast(
      qc,
      queryKey,
      'write',
      { ...serverInsert, replies: ['server reply'], creditsUsed: 42 },
      { keysAllowedToCreate: [] }
    );

    expect(readQuests(qc).find(quest => quest.id === 'real_quest_id')).toMatchObject({
      replies: ['server reply'],
      creditsUsed: 42,
    });
  });

  it('recovers a completed reply after a late dispatch insert temporarily blanks it', () => {
    const qc = seedQueryClient([]);
    createOptimisticPromptBubble(qc, sessionId, 'do the thing');
    swapOptimisticPromptBubbleId(qc, sessionId, 'real_quest_id');
    appendReplyToLatestOptimisticBubble(qc, sessionId, 'client reply', 'exec_1');

    const dispatchInsert = makeQuest({
      id: 'real_quest_id',
      updatedAt: new Date('2025-01-01'),
      prompt: 'do the thing',
      replies: [],
    });
    updateSingleQueryDataFast(qc, queryKey, 'write', dispatchInsert, { keysAllowedToCreate: [] });
    expect(readQuests(qc)[0].replies).toEqual([]);

    updateSingleQueryDataFast(
      qc,
      queryKey,
      'write',
      { ...dispatchInsert, updatedAt: new Date('2025-01-02'), replies: ['server reply'] },
      { keysAllowedToCreate: [] }
    );
    expect(readQuests(qc)[0].replies).toEqual(['server reply']);
  });
});

describe('optimistic quest marker', () => {
  it('marks buildOptimisticQuest output', () => {
    expect(buildOptimisticQuest(sessionId, 'hello')).toMatchObject({ _optimistic: true });
  });

  it('keeps the marker on createOptimisticQuest errors', async () => {
    const qc = seedQueryClient([]);

    await expect(
      createOptimisticQuest(qc, sessionId, 'hello', async () => {
        throw new Error('boom');
      })
    ).rejects.toThrow('boom');

    expect(readQuests(qc)[0]).toMatchObject({ _optimistic: true, status: 'done' });
  });
});

describe('swapOptimisticPromptBubbleId', () => {
  it('renames the optimistic bubble to the real id when no collision exists', () => {
    const optimistic = {
      ...makeQuest({ id: 'optimistic-quest-sess_abc-12345', prompt: 'do the thing' }),
      _optimistic: true,
    };
    const qc = seedQueryClient([optimistic]);

    swapOptimisticPromptBubbleId(qc, sessionId, 'real_quest_id');

    const quests = readQuests(qc);
    expect(quests).toHaveLength(1);
    expect(quests[0].id).toBe('real_quest_id');
    expect(quests[0].prompt).toBe('do the thing');
    expect(quests[0]).toMatchObject({ _optimistic: true });
  });

  it('drops the optimistic bubble when the real id is already present (change-stream race)', () => {
    const optimistic = makeQuest({ id: 'optimistic-quest-sess_abc-12345', prompt: 'do the thing' });
    const real = makeQuest({ id: 'real_quest_id', prompt: 'do the thing' });
    const qc = seedQueryClient([optimistic, real]);

    swapOptimisticPromptBubbleId(qc, sessionId, 'real_quest_id');

    const quests = readQuests(qc);
    expect(quests).toHaveLength(1);
    expect(quests[0].id).toBe('real_quest_id');
  });

  it('is a no-op when no optimistic bubble exists in the session', () => {
    const real = makeQuest({ id: 'real_quest_id', prompt: 'do the thing' });
    const qc = seedQueryClient([real]);

    swapOptimisticPromptBubbleId(qc, sessionId, 'different_real_id');

    const quests = readQuests(qc);
    expect(quests).toHaveLength(1);
    expect(quests[0].id).toBe('real_quest_id');
  });

  it('is a no-op when the cache key is empty', () => {
    const qc = new QueryClient();
    expect(() => swapOptimisticPromptBubbleId(qc, sessionId, 'real_quest_id')).not.toThrow();
    expect(qc.getQueryData(queryKey)).toBeUndefined();
  });

  it('only touches the matching session — sibling sessions are untouched', () => {
    const optimistic = makeQuest({ id: 'optimistic-quest-sess_abc-12345', prompt: 'do the thing' });
    const qc = seedQueryClient([optimistic]);
    // Seed an unrelated session that also has an optimistic-looking entry
    const otherKey = ['quests', 'session', 'sess_xyz'];
    const otherOptimistic = makeQuest({
      id: 'optimistic-quest-sess_xyz-99999',
      sessionId: 'sess_xyz',
      prompt: 'unrelated',
    });
    qc.setQueryData(otherKey, {
      pages: [{ data: [otherOptimistic], hasMore: false }],
      pageParams: [{ page: 1 }],
    });

    swapOptimisticPromptBubbleId(qc, sessionId, 'real_quest_id');

    const otherData = qc.getQueryData(otherKey) as { pages: Array<{ data: IChatHistoryItemDocument[] }> } | undefined;
    expect(otherData?.pages[0].data[0].id).toBe('optimistic-quest-sess_xyz-99999');
  });
});

describe('updateOptimisticQuest (same-id re-run)', () => {
  it("resets the cached quest's status before the request resolves", async () => {
    const qc = seedQueryClient([makeQuest({ id: 'rerun', status: 'done', replies: ['old answer'] })]);
    let statusDuringRequest: string | undefined = 'unset';
    let repliesDuringRequest: string[] | undefined;

    await updateOptimisticQuest(qc, 'rerun', sessionId, { replies: [], status: undefined }, async () => {
      const [cached] = readQuests(qc);
      statusDuringRequest = cached.status;
      repliesDuringRequest = cached.replies;
      return { quest: makeQuest({ id: 'rerun', status: 'running' }), session: { id: sessionId } as never };
    });

    expect(statusDuringRequest).toBeUndefined();
    expect(repliesDuringRequest).toEqual([]);
    expect(readQuests(qc)[0].status).toBe('running');
  });

  it('keeps a quest a frame already finished when the send response is a stale running copy', async () => {
    const qc = seedQueryClient([makeQuest({ id: 'rerun', status: 'done', replies: ['old answer'] })]);

    await updateOptimisticQuest(qc, 'rerun', sessionId, { replies: [], status: undefined }, async () => {
      updateSingleQueryDataFast(
        qc,
        queryKey,
        'write',
        makeQuest({ id: 'rerun', status: 'done', replies: ['new answer'], updatedAt: new Date('2100-01-01') }),
        { keysAllowedToCreate: [] }
      );
      // The turns path resolves with a timestamp-less stub, which the timestamp ordering cannot reject.
      const stub = { id: 'rerun', sessionId, status: 'running' } as IChatHistoryItemDocument;
      return { quest: stub, session: { id: sessionId } as never };
    });

    expect(readQuests(qc)[0]).toMatchObject({ status: 'done', replies: ['new answer'] });
  });

  it('still writes the error state when the request fails', async () => {
    const qc = seedQueryClient([makeQuest({ id: 'rerun', status: 'done' })]);

    await expect(
      updateOptimisticQuest(qc, 'rerun', sessionId, { status: undefined }, async () => {
        throw new Error('boom');
      })
    ).rejects.toThrow('boom');

    const [cached] = readQuests(qc);
    expect(cached.status).toBe('done');
    expect(cached.replies?.[0]).toContain('**Error:**');
    expect(cached).not.toHaveProperty('_optimistic');
  });

  it('keeps the rerun error when an older running server frame arrives', async () => {
    const qc = seedQueryClient([
      makeQuest({ id: 'rerun', status: 'done', updatedAt: new Date('2025-01-01'), replies: ['old answer'] }),
    ]);

    await expect(
      updateOptimisticQuest(qc, 'rerun', sessionId, { status: undefined }, async () => {
        throw new Error('boom');
      })
    ).rejects.toThrow('boom');

    updateSingleQueryDataFast(
      qc,
      queryKey,
      'write',
      makeQuest({ id: 'rerun', status: 'running', updatedAt: new Date('2020-01-01'), replies: [] }),
      { keysAllowedToCreate: [] }
    );

    expect(readQuests(qc)[0]).toMatchObject({ status: 'done', replies: [expect.stringContaining('**Error:**')] });
  });

  it('replaces the rerun error with a genuinely newer server document', async () => {
    const qc = seedQueryClient([makeQuest({ id: 'rerun', status: 'done' })]);

    await expect(
      updateOptimisticQuest(qc, 'rerun', sessionId, { status: undefined }, async () => {
        throw new Error('boom');
      })
    ).rejects.toThrow('boom');

    updateSingleQueryDataFast(
      qc,
      queryKey,
      'write',
      makeQuest({ id: 'rerun', status: 'done', updatedAt: new Date('2100-01-01'), replies: ['server result'] }),
      { keysAllowedToCreate: [] }
    );

    expect(readQuests(qc)[0]).toMatchObject({ status: 'done', replies: ['server result'] });
  });
});

describe('createOptimisticQuest when the answer finishes before the send resolves', () => {
  const realId = 'sess_real';
  const sentQuest = () => makeQuest({ id: 'q-1', sessionId: realId, status: 'running', replies: [] });

  beforeEach(() => {
    useStreamingState.getState().resetStreaming(sessionId);
    useStreamingState.getState().resetStreaming(realId);
  });

  it('does not restart streaming the caller already started and the turn already ended', async () => {
    const qc = new QueryClient();
    useStreamingState.getState().startStreaming(realId);

    await createOptimisticQuest(qc, sessionId, 'hello', async () => {
      useStreamingState.getState().completeStreaming(realId);
      return { quest: sentQuest(), session: { id: realId } as never, streamingStarted: true };
    });

    expect(useStreamingState.getState().isStreamingSession(realId)).toBe(false);
  });

  it('keeps the finished quest when the stale running response arrives late', async () => {
    const qc = new QueryClient();
    const realKey = ['quests', 'session', realId];

    await createOptimisticQuest(qc, sessionId, 'hello', async () => {
      qc.setQueryData(realKey, {
        pages: [
          {
            data: [
              makeQuest({ id: 'optimistic-quest-' + sessionId, status: 'running', _optimistic: true } as never),
              makeQuest({ id: 'q-1', sessionId: realId, status: 'done', replies: ['ok'] }),
            ],
            hasMore: false,
          },
        ],
        pageParams: [{ page: 1 }],
      });
      return { quest: sentQuest(), session: { id: realId } as never, streamingStarted: true };
    });

    const real = qc.getQueryData(realKey) as { pages: Array<{ data: IChatHistoryItemDocument[] }> };
    expect(real.pages[0].data).toEqual([expect.objectContaining({ id: 'q-1', status: 'done', replies: ['ok'] })]);
  });

  it('refetches the real session quests when the sent quest already finished, so credits arrive', async () => {
    const qc = new QueryClient();
    const spy = vi.spyOn(qc, 'invalidateQueries');

    await createOptimisticQuest(qc, sessionId, 'hello', async () => ({
      quest: makeQuest({ id: 'q-1', sessionId: realId, status: 'done', replies: ['ok'] }),
      session: { id: realId } as never,
      streamingStarted: true,
    }));

    expect(spy).toHaveBeenCalledWith({ queryKey: ['quests', 'session', realId], exact: true });
  });

  it('marks an already existing real session list stale when the sent quest already finished', async () => {
    const qc = new QueryClient();
    const realKey = ['quests', 'session', realId];
    qc.setQueryData(realKey, { pages: [{ data: [], hasMore: false }], pageParams: [{ page: 1 }] });

    await createOptimisticQuest(qc, sessionId, 'hello', async () => ({
      quest: makeQuest({ id: 'q-1', sessionId: realId, status: 'done', replies: ['ok'] }),
      session: { id: realId } as never,
      streamingStarted: true,
    }));

    expect(qc.getQueryState(realKey)?.isInvalidated).toBe(true);
  });

  it('does not refetch the real session quests while the sent quest is still running', async () => {
    const qc = new QueryClient();
    const spy = vi.spyOn(qc, 'invalidateQueries');
    useStreamingState.getState().startStreaming(realId);

    await createOptimisticQuest(qc, sessionId, 'hello', async () => ({
      quest: sentQuest(),
      session: { id: realId } as never,
      streamingStarted: true,
    }));

    expect(spy).not.toHaveBeenCalled();
  });

  it('refetches the real session quests when the read is still running but a dropped terminal frame ended the turn', async () => {
    const qc = new QueryClient();
    const spy = vi.spyOn(qc, 'invalidateQueries');
    useStreamingState.getState().startStreaming(realId);

    await createOptimisticQuest(qc, sessionId, 'hello', async () => {
      useStreamingState.getState().completeStreaming(realId);
      return { quest: sentQuest(), session: { id: realId } as never, streamingStarted: true };
    });

    expect(spy).toHaveBeenCalledWith({ queryKey: ['quests', 'session', realId], exact: true });
  });

  it('refetches the real session quests when the read is still running but the entry ended in error', async () => {
    const qc = new QueryClient();
    const spy = vi.spyOn(qc, 'invalidateQueries');
    useStreamingState.getState().startStreaming(realId);

    await createOptimisticQuest(qc, sessionId, 'hello', async () => {
      useStreamingState.getState().errorStreaming(realId);
      return { quest: sentQuest(), session: { id: realId } as never, streamingStarted: true };
    });

    expect(spy).toHaveBeenCalledWith({ queryKey: ['quests', 'session', realId], exact: true });
  });

  it('refetches the real session quests when the read is still running but the entry was cancelled', async () => {
    const qc = new QueryClient();
    const spy = vi.spyOn(qc, 'invalidateQueries');
    useStreamingState.getState().startStreaming(realId);

    await createOptimisticQuest(qc, sessionId, 'hello', async () => {
      useStreamingState.getState().cancelStreaming(realId);
      return { quest: sentQuest(), session: { id: realId } as never, streamingStarted: true };
    });

    expect(spy).toHaveBeenCalledWith({ queryKey: ['quests', 'session', realId], exact: true });
  });

  it('refetches the real session quests when the sent quest is settled even though the entry still streams', async () => {
    const qc = new QueryClient();
    const spy = vi.spyOn(qc, 'invalidateQueries');
    useStreamingState.getState().startStreaming(realId);

    await createOptimisticQuest(qc, sessionId, 'hello', async () => ({
      quest: makeQuest({ id: 'q-1', sessionId: realId, status: 'done', replies: ['ok'] }),
      session: { id: realId } as never,
      streamingStarted: true,
    }));

    expect(spy).toHaveBeenCalledWith({ queryKey: ['quests', 'session', realId], exact: true });
  });

  it('still marks the real session streaming for a send that does not start it itself', async () => {
    const qc = new QueryClient();
    const spy = vi.spyOn(qc, 'invalidateQueries');

    await createOptimisticQuest(qc, sessionId, 'hello', async () => ({
      quest: sentQuest(),
      session: { id: realId } as never,
    }));

    expect(useStreamingState.getState().isStreamingSession(realId)).toBe(true);
    expect(spy).not.toHaveBeenCalled();
  });
});

// Agent-mode job cards render from the bubble's generationJobs. The run pushes each new job mid-run, so the cards
// must land on that run's bubble without waiting for the persisted quest to replace it.
describe('addGenerationJobsToRunBubble', () => {
  const song = { id: 'job-song', kind: 'music' } as const;
  const clip = { id: 'job-clip', kind: 'video' } as const;
  const jobsOf = (qc: QueryClient, id: string) => readQuests(qc).find(q => q.id === id)?.generationJobs;

  it('adds the jobs to the run quest, keeping earlier ones and skipping repeats', () => {
    const qc = seedQueryClient([
      makeQuest({ id: 'other_quest', replies: ['older answer'] }),
      makeQuest({ id: 'run_quest', generationJobs: [song] }),
    ]);
    addGenerationJobsToRunBubble(qc, sessionId, 'run_quest', [song, clip]);
    expect(jobsOf(qc, 'run_quest')).toEqual([song, clip]);
    expect(jobsOf(qc, 'other_quest')).toBeUndefined();
  });

  it("puts each of two overlapping runs' jobs on its own bubble", () => {
    const qc = seedQueryClient([makeQuest({ id: 'run_a' }), makeQuest({ id: 'run_b' })]);
    addGenerationJobsToRunBubble(qc, sessionId, 'run_b', [clip]);
    addGenerationJobsToRunBubble(qc, sessionId, 'run_a', [song]);
    expect(jobsOf(qc, 'run_a')).toEqual([song]);
    expect(jobsOf(qc, 'run_b')).toEqual([clip]);
  });

  it('leaves an older empty bubble alone when the run quest is not cached', () => {
    const qc = seedQueryClient([]);
    createOptimisticPromptBubble(qc, sessionId, 'a cancelled ask');
    addGenerationJobsToRunBubble(qc, sessionId, 'not_cached', [song]);
    expect(readQuests(qc).every(q => q.generationJobs === undefined)).toBe(true);
  });

  it('keeps the jobs when the run completes and its reply is appended', () => {
    const qc = seedQueryClient([]);
    createOptimisticPromptBubble(qc, sessionId, 'make me a song');
    swapOptimisticPromptBubbleId(qc, sessionId, 'run_quest');
    addGenerationJobsToRunBubble(qc, sessionId, 'run_quest', [song]);
    appendReplyToLatestOptimisticBubble(qc, sessionId, 'your song is on the way', 'exec_1');
    expect(readQuests(qc)[0]).toMatchObject({ replies: ['your song is on the way'], generationJobs: [song] });
  });

  it('lets the persisted quest still replace the patched bubble', () => {
    const qc = seedQueryClient([]);
    createOptimisticPromptBubble(qc, sessionId, 'make me a song');
    swapOptimisticPromptBubbleId(qc, sessionId, 'run_quest');
    addGenerationJobsToRunBubble(qc, sessionId, 'run_quest', [song]);
    updateSingleQueryDataFast(
      qc,
      queryKey,
      'write',
      makeQuest({
        id: 'run_quest',
        replies: ['server reply'],
        generationJobs: [song],
        updatedAt: new Date('2025-01-01'),
      }),
      { keysAllowedToCreate: [] }
    );
    expect(readQuests(qc)[0]).toMatchObject({ replies: ['server reply'], generationJobs: [song] });
  });
});

describe('setPendingActionOnRunBubble', () => {
  const action = { tool: 'create_issue', params: { title: 't' }, ts: 1 };
  const actionOf = (qc: QueryClient, id: string) => readQuests(qc).find(q => q.id === id)?.pendingAction;

  it('sets the action on the matching quest only, replacing an earlier one', () => {
    const qc = seedQueryClient([
      makeQuest({ id: 'other_quest' }),
      makeQuest({ id: 'run_quest', pendingAction: { tool: 'old', params: {}, ts: 0 } }),
    ]);
    setPendingActionOnRunBubble(qc, sessionId, 'run_quest', action);
    expect(actionOf(qc, 'run_quest')).toEqual(action);
    expect(actionOf(qc, 'other_quest')).toBeUndefined();
  });

  it('is a no-op when the run quest is not cached', () => {
    const qc = seedQueryClient([]);
    createOptimisticPromptBubble(qc, sessionId, 'a cancelled ask');
    setPendingActionOnRunBubble(qc, sessionId, 'not_cached', action);
    expect(readQuests(qc).every(q => q.pendingAction === undefined)).toBe(true);
  });

  it('lets the persisted quest still replace the patched bubble', () => {
    const qc = seedQueryClient([]);
    createOptimisticPromptBubble(qc, sessionId, 'create an issue');
    swapOptimisticPromptBubbleId(qc, sessionId, 'run_quest');
    setPendingActionOnRunBubble(qc, sessionId, 'run_quest', action);
    updateSingleQueryDataFast(
      qc,
      queryKey,
      'write',
      makeQuest({
        id: 'run_quest',
        replies: ['server reply'],
        pendingAction: action,
        updatedAt: new Date('2025-01-01'),
      }),
      { keysAllowedToCreate: [] }
    );
    expect(readQuests(qc)[0]).toMatchObject({ replies: ['server reply'], pendingAction: action });
  });
});
