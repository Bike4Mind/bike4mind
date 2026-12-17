import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { IDataLakeDocument } from '@bike4mind/common';
import type { LakeMemorySourceCoverageRow } from '@bike4mind/database';

const h = vi.hoisted(() => ({
  lake: {} as IDataLakeDocument,
  files: new Map<
    string,
    { id: string; fileName: string; tags: { name: string }[]; chunkCount: number; isChunking: boolean }
  >(),
  text: new Map<string, string>(),
  rows: new Map<string, LakeMemorySourceCoverageRow>(),
  calls: [] as string[],
  fail: new Set<string>(),
  owns: true,
  throwOnComplete: false,
  reserve: vi.fn(),
  settle: vi.fn(),
  refund: vi.fn(),
  provider: vi.fn(),
  embed: vi.fn(),
  factory: vi.fn(),
  append: vi.fn(),
  refresh: vi.fn(),
  keys: vi.fn(),
}));

vi.mock('@bike4mind/database', () => ({
  apiKeyRepository: {},
  adminSettingsRepository: {},
  userRepository: { findById: async (id: string) => ({ id }) },
  dataLakeRepository: {
    findById: async () => h.lake,
    claimLakeMemoryExtraction: async (_id: string, at: Date) => {
      h.lake.lakeMemoryExtractionAt = at;
      return true;
    },
    releaseLakeMemoryExtraction: async () => undefined,
    getLakeMemoryRehomeAt: async () => h.lake.lakeMemoryRehomeAt ?? null,
    getLakeMemoryFence: async () => ({ exists: true, purgedAt: h.lake.lakeMemoryPurgedAt ?? null }),
    setLakeMemoryProgressIfOwned: async (
      _id: string,
      at: Date,
      fence: Date | null,
      progress: {
        generation: string;
        scopeKey: string;
        passStartedAt: Date | null;
        cursor: string | null;
      }
    ) => {
      if (
        !h.owns ||
        h.lake.lakeMemoryExtractionAt?.getTime() !== at.getTime() ||
        (h.lake.lakeMemoryPurgedAt?.getTime() ?? null) !== (fence?.getTime() ?? null)
      )
        return false;
      Object.assign(h.lake, {
        lakeMemoryCoverageGeneration: progress.generation,
        lakeMemoryCoverageScopeKey: progress.scopeKey,
        lakeMemoryPassStartedAt: progress.passStartedAt,
        lakeMemoryCursor: progress.cursor,
      });
      return true;
    },
  },
  fabFileRepository: {
    findById: async (id: string) => h.files.get(id) ?? null,
    findLakeMemoryExtractionMembers: async (_scope: unknown, options: { after: string | null; limit: number }) =>
      [...h.files.values()]
        .filter(file => !options.after || file.id > options.after)
        .sort((a, b) => a.id.localeCompare(b.id))
        .slice(0, options.limit)
        .map(file => ({ ...file, fabFileId: file.id })),
  },
  fabFileChunkRepository: {
    findTextsByFabFileId: async (id: string) => (h.text.has(id) ? [{ text: h.text.get(id) }] : []),
  },
  memoryLedgerRepository: {
    markSourceShredded: async (_kind: string, _tag: string, _owner: string, id: string) => {
      h.rows.delete(id);
      return 1;
    },
  },
  lakeMemorySourceCoverageRepository: {
    find: async (_lake: string, id: string) => h.rows.get(id) ?? null,
    claim: async (input: Omit<LakeMemorySourceCoverageRow, 'token' | 'status'>, previous: string | null) => {
      const row = h.rows.get(input.fabFileId);
      if ((row && (row.token !== previous || row.status === 'pending')) || (!row && previous)) return null;
      const claimed = { ...input, token: `token-${Math.random()}`, status: 'pending' as const };
      h.rows.set(input.fabFileId, claimed);
      return claimed;
    },
    owns: async (_lake: string, id: string, token: string) => h.rows.get(id)?.token === token,
    complete: async (_lake: string, id: string, token: string) => {
      if (h.throwOnComplete) throw new Error('receipt write failed');
      const row = h.rows.get(id);
      if (!row || row.token !== token) return false;
      row.status = 'covered';
      return true;
    },
    fail: async (_lake: string, id: string, token: string) => {
      const row = h.rows.get(id);
      if (row?.token === token) row.status = 'failed';
    },
    discard: async (_lake: string, id: string, token: string) => {
      if (h.rows.get(id)?.token === token) h.rows.delete(id);
    },
  },
}));
vi.mock('@bike4mind/services', () => ({
  apiKeyService: { getEffectiveLLMApiKeys: (...args: unknown[]) => h.keys(...args) },
  dataLakeService: {
    lakeMembershipScope: () => ({}),
    lakeMembershipSignals: () => ({ inLake: true }),
    lakeMemoryOwnerId: (lake: { createdByUserId: string; ownerKind?: string }) =>
      lake.ownerKind === 'platform' ? 'platform-principal' : lake.createdByUserId,
    isPlatformLake: (lake: { ownerKind?: string }) => lake.ownerKind === 'platform',
  },
}));
vi.mock('@bike4mind/services/llm', () => import('../../../../b4m-core/services/src/llm/LakeMemoryExtractionService'));
vi.mock('@bike4mind/llm-adapters', async importOriginal => ({
  ...(await importOriginal<typeof import('@bike4mind/llm-adapters')>()),
  getAvailableModels: async () => [
    { id: 'gpt-4.1-mini-2025-04-14', backend: 'openai', pricePerInputToken: 1, pricePerOutputToken: 1 },
  ],
  getLlmByModel: () => ({ complete: (...args: unknown[]) => h.provider(...args) }),
}));
vi.mock('@bike4mind/server-utils/billing/meterPlatformCompletion', () => ({
  createCompletionMeter: (...args: unknown[]) => {
    h.factory(...args);
    return h.reserve;
  },
}));
vi.mock('@bike4mind/server-utils/memory/mementoEmbedder', () => ({ createMementoEmbedder: () => h.embed }));
vi.mock('@bike4mind/server-utils/memory/mementoLedgerMirror', () => ({
  createLedgerAppendSession: async () => ({ append: (...args: unknown[]) => h.append(...args) }),
}));
vi.mock('@bike4mind/server-utils/memory/lakeMemoryRefresh', () => ({ createLakeMemoryRefresher: () => h.refresh }));

import { extractLakeMemoryForBatch } from './extractLakeMemory';
const logger = { log: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), updateMetadata: vi.fn() };
const id = (n: number) => n.toString(16).padStart(24, '0');
const add = (n: number, text = `Source ${n}`) => {
  const key = id(n);
  h.files.set(key, { id: key, fileName: `source-${n}`, tags: [], chunkCount: 1, isChunking: false });
  h.text.set(key, text);
};
const run = (restart = false) => extractLakeMemoryForBatch({ dataLakeId: 'lake', restart }, logger);

beforeEach(() => {
  vi.clearAllMocks();
  h.lake = {
    id: 'lake',
    createdByUserId: 'owner',
    datalakeTag: 'lake:test',
    lakeMemoryEnabled: true,
  } as IDataLakeDocument;
  h.files.clear();
  h.text.clear();
  h.rows.clear();
  h.fail.clear();
  h.calls.length = 0;
  h.owns = true;
  h.throwOnComplete = false;
  h.keys.mockResolvedValue({});
  h.reserve.mockImplementation(async () => {
    h.calls.push('reserve');
    return { settle: h.settle, refund: h.refund };
  });
  h.settle.mockImplementation(async () => {
    h.calls.push('settle');
    return 1;
  });
  h.refund.mockResolvedValue(undefined);
  h.embed.mockResolvedValue([1, 0]);
  h.append.mockResolvedValue(true);
  h.refresh.mockResolvedValue({ complete: true, refreshed: 1 });
  h.provider.mockImplementation(
    async (
      _model: unknown,
      messages: { content: string }[],
      _options: unknown,
      callback: (texts: string[], info: { inputTokens: number; outputTokens: number }) => Promise<void>
    ) => {
      h.calls.push('provider');
      for (const name of h.fail) if (messages[0].content.includes(name)) throw new Error('provider failed');
      await callback([JSON.stringify({ facts: [{ fact: 'A durable source fact.', importance: 5 }] })], {
        inputTokens: 10,
        outputTokens: 4,
      });
    }
  );
});

describe('incremental lake memory coverage', () => {
  it('extracts a platform lake on platform keys with a record-only meter, never the creator', async () => {
    h.lake = { ...h.lake, ownerKind: 'platform' } as IDataLakeDocument;
    add(1);

    await run();

    expect(h.keys).toHaveBeenCalledWith(null, expect.anything(), expect.anything());
    expect(h.factory).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'platform-principal' }),
      expect.anything(),
      'data lake memory extraction',
      expect.objectContaining({ recordOnly: { dataLakeId: 'lake' } })
    );
  });

  it('keeps a person-owned lake on its creator keys and a held credit', async () => {
    add(1);

    await run();

    expect(h.keys).toHaveBeenCalledWith('owner', expect.anything(), expect.anything());
    expect(h.factory.mock.calls[0][3]).not.toHaveProperty('recordOnly');
  });

  it('refuses retryably, claiming nothing, while the lake memory write fence is held', async () => {
    h.lake = { ...h.lake, lakeMemoryRehomeAt: new Date() } as IDataLakeDocument;
    add(1);

    await expect(run()).rejects.toMatchObject({ name: 'LakeMemoryFencedError', statusCode: 409 });
    expect(h.provider).not.toHaveBeenCalled();
    expect(h.rows.size).toBe(0);
  });
  it('walks again without creating a meter, reservation or provider work for identical input', async () => {
    add(1);
    await run();
    expect(h.rows.get(id(1))?.status).toBe('covered');
    expect(h.calls).toEqual(['reserve', 'provider', 'settle']);
    vi.clearAllMocks();
    h.calls.length = 0;
    await run();
    expect(h.factory).not.toHaveBeenCalled();
    expect(h.reserve).not.toHaveBeenCalled();
    expect(h.provider).not.toHaveBeenCalled();
    expect(h.embed).not.toHaveBeenCalled();
    expect(h.keys).not.toHaveBeenCalled();
    expect(h.refresh).toHaveBeenCalledTimes(1);
  });
  it('continues a partially refreshed first source without re-extraction or losing its pass timestamp', async () => {
    add(1);
    await run();
    vi.clearAllMocks();
    h.refresh.mockResolvedValueOnce({ complete: false, refreshed: 100 });
    expect((await run()).hasMore).toBe(true);
    const passStartedAt = h.lake.lakeMemoryPassStartedAt;
    expect(h.lake.lakeMemoryCursor).toBeNull();
    expect(passStartedAt).toBeInstanceOf(Date);
    expect((await run()).hasMore).toBe(false);
    expect(h.reserve).not.toHaveBeenCalled();
    expect(h.provider).not.toHaveBeenCalled();
    expect(h.refresh).toHaveBeenCalledTimes(2);
  });
  it('pays only for one changed source and preserves the other covered source', async () => {
    add(1);
    add(2);
    await run();
    vi.clearAllMocks();
    h.calls.length = 0;
    h.text.set(id(2), 'Changed extraction input');
    await run();
    expect(h.calls).toEqual(['reserve', 'provider', 'settle']);
    expect(h.refresh).toHaveBeenCalledTimes(1);
  });
  it('does not include irrelevant metadata or vector upkeep in the fingerprint', async () => {
    add(1);
    await run();
    Object.assign(h.files.get(id(1))!, { updatedAt: new Date(), vector: [0, 1], notes: 'not extraction input' });
    vi.clearAllMocks();
    await run();
    expect(h.reserve).not.toHaveBeenCalled();
  });
  it('retains failed A while healthy B stays covered and is not billed on the retry pass', async () => {
    add(1);
    add(2);
    h.fail.add('source-1');
    await run();
    expect(h.rows.get(id(1))?.status).toBe('failed');
    expect(h.rows.get(id(2))?.status).toBe('covered');
    h.fail.clear();
    vi.clearAllMocks();
    await run();
    expect(h.reserve).toHaveBeenCalledTimes(1);
    expect(h.rows.get(id(1))?.status).toBe('covered');
    expect(h.refresh).toHaveBeenCalledTimes(1);
  });
  it('discovers a late visible source regardless of its old timestamps', async () => {
    add(2);
    await run();
    vi.clearAllMocks();
    add(1);
    Object.assign(h.files.get(id(1))!, { updatedAt: new Date('2000-01-01') });
    await run();
    expect(h.reserve).toHaveBeenCalledTimes(1);
    expect(h.rows.get(id(1))?.status).toBe('covered');
  });
  it('does not cover declared chunks that have not arrived, then processes the late insertion', async () => {
    add(1);
    h.text.delete(id(1));
    await run();
    expect(h.rows.has(id(1))).toBe(false);
    expect(h.reserve).not.toHaveBeenCalled();
    h.text.set(id(1), 'Late chunk content');
    await run();
    expect(h.reserve).toHaveBeenCalledTimes(1);
  });
  it('retains unknown pending state across a manual restart while processing healthy sources', async () => {
    add(1);
    add(2);
    h.throwOnComplete = true;
    await run();
    expect(h.rows.get(id(1))?.status).toBe('pending');
    h.throwOnComplete = false;
    vi.clearAllMocks();
    add(3);
    await run(true);
    expect(h.provider).toHaveBeenCalledTimes(1);
    expect(h.rows.get(id(1))?.status).toBe('pending');
    expect(h.rows.get(id(3))?.status).toBe('covered');
  });
  it('walks beyond a full slice of pending sources so healthy later sources are not starved', async () => {
    add(1);
    h.throwOnComplete = true;
    await run();
    h.throwOnComplete = false;
    const pending = h.rows.get(id(1))!;
    for (let n = 2; n <= 100; n++) {
      add(n);
      h.rows.set(id(n), { ...pending, fabFileId: id(n), token: id(n) });
    }
    add(101);
    vi.clearAllMocks();
    expect((await run()).hasMore).toBe(true);
    expect(h.reserve).not.toHaveBeenCalled();
    expect(h.lake.lakeMemoryCursor).toBe(id(100));
    expect((await run()).hasMore).toBe(false);
    expect(h.reserve).toHaveBeenCalledTimes(1);
    expect(h.rows.get(id(101))?.status).toBe('covered');
    expect(h.rows.get(id(1))?.status).toBe('pending');
  });
  it('forces a paid full rebuild for covered receipts on an explicit restart', async () => {
    add(1);
    await run();
    vi.clearAllMocks();
    await run(true);
    expect(h.reserve).toHaveBeenCalledTimes(1);
  });
  it('persists a bounded source cursor and skips already covered sources after completion', async () => {
    for (let n = 1; n <= 102; n++) add(n);
    expect((await run()).hasMore).toBe(true);
    expect(h.lake.lakeMemoryCursor).toBe(id(100));
    expect((await run()).hasMore).toBe(false);
    expect(h.rows.size).toBe(102);
    vi.clearAllMocks();
    expect((await run()).hasMore).toBe(true);
    expect(h.reserve).not.toHaveBeenCalled();
  });
  it('does not admit paid work after losing the owned lake lease', async () => {
    add(1);
    h.owns = false;
    await run();
    expect(h.reserve).not.toHaveBeenCalled();
    expect(h.rows.size).toBe(0);
  });
  it('does not append facts or mark covered when the lease changes during embedding', async () => {
    add(1);
    h.embed.mockImplementationOnce(async () => {
      h.owns = false;
      return [1, 0];
    });
    await run();
    expect(h.reserve).toHaveBeenCalledTimes(1);
    expect(h.append).not.toHaveBeenCalled();
    expect(h.rows.get(id(1))?.status).toBe('pending');
  });
  it('does not write coverage if the ledger refuses facts after a purge', async () => {
    add(1);
    h.append.mockResolvedValue(false);
    await run();
    expect(h.rows.has(id(1))).toBe(false);
    expect(h.lake.lakeMemoryCursor).toBeNull();
  });
});
