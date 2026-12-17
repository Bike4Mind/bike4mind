import { beforeEach, describe, expect, it, vi } from 'vitest';

const quest = vi.hoisted(() => ({
  collection: { createIndex: vi.fn() },
  schema: { indexes: vi.fn() },
}));
vi.mock('@bike4mind/database', () => ({ Quest: quest }));

import migration from './20261214093223_ensure-quest-realtime-voice-turn-index';

const turnSpec = [
  { sessionId: 1, conversationItemId: 1, 'promptMeta.session.userId': 1 },
  {
    name: 'sessionId_realtimeVoiceTurn',
    unique: true,
    partialFilterExpression: { 'promptMeta.session.inputMode': 'voice' },
  },
];

describe('ensure quest realtime voice turn index migration', () => {
  beforeEach(() => vi.resetAllMocks());

  it('builds only the sessionId_realtimeVoiceTurn index, with the schema options', async () => {
    quest.schema.indexes.mockReturnValue([[{ sessionId: 1 }, { name: 'other' }], [{ status: 1 }], turnSpec]);

    await migration.up();

    expect(quest.collection.createIndex).toHaveBeenCalledExactlyOnceWith(...turnSpec);
  });

  it('fails loudly when the schema no longer declares the index', async () => {
    quest.schema.indexes.mockReturnValue([[{ sessionId: 1 }, { name: 'other' }]]);

    await expect(migration.up()).rejects.toThrow(/no sessionId_realtimeVoiceTurn index/);
    expect(quest.collection.createIndex).not.toHaveBeenCalled();
  });

  it('down is a no-op', async () => {
    await expect(migration.down()).resolves.toBeUndefined();
  });
});
