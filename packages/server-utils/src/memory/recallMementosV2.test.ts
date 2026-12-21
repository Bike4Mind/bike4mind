import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  createStore: vi.fn(),
  readProfile: vi.fn(),
  recall: vi.fn(),
}));

vi.mock('./userMemoryStore', () => ({ createUserMemoryStore: h.createStore }));
vi.mock('./mementoLedgerMirror', () => ({ isMementosV2Enabled: vi.fn() }));
vi.mock('./mementoQueryEmbedding', () => ({
  embedMementoQuery: vi.fn(async () => ({ vector: [], model: '' })),
}));
vi.mock('@bike4mind/memory', () => ({ recall: h.recall, embeddingScorer: vi.fn() }));

import { recallMementosV2 } from './recallMementosV2';

describe('recallMementosV2 store choice', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.createStore.mockReturnValue({ readProfile: h.readProfile });
    h.readProfile.mockResolvedValue({ principal: { kind: 'user', id: 'u1' }, beliefs: [] });
    h.recall.mockReturnValue([]);
  });

  it('recalls from the ledger and the mementos by default', async () => {
    await recallMementosV2('u1', 'q', { enabled: true });

    expect(h.createStore).toHaveBeenCalledWith('u1', { ledger: true });
  });

  it('recalls from the mementos alone when the ledger is left out', async () => {
    await recallMementosV2('u1', 'q', { enabled: true, ledger: false });

    expect(h.createStore).toHaveBeenCalledWith('u1', { ledger: false });
  });
});
