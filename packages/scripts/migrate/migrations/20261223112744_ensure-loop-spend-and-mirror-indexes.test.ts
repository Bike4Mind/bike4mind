import { afterEach, expect, it, vi } from 'vitest';
import { AgentExecutionModel, LoopMirror } from '@bike4mind/database';
import migration from './20261223112744_ensure-loop-spend-and-mirror-indexes';

afterEach(() => vi.restoreAllMocks());

it('builds the two indexes with their schema options', async () => {
  const execution = vi.spyOn(AgentExecutionModel.collection, 'createIndex').mockResolvedValue('ok');
  const mirror = vi.spyOn(LoopMirror.collection, 'createIndex').mockResolvedValue('ok');

  await migration.up();

  expect(execution.mock.calls).toEqual([
    [
      { loopSpendId: 1, createdAt: 1 },
      expect.objectContaining({ partialFilterExpression: { loopSpendId: { $exists: true } } }),
    ],
  ]);
  expect(mirror.mock.calls).toEqual([[{ userId: 1, localLoopId: 1 }, expect.objectContaining({ unique: true })]]);
});
