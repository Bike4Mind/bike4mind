import { describe, it, expect, vi, beforeEach } from 'vitest';

const h = vi.hoisted(() => ({
  applyCorpusAction: vi.fn(),
  lakeConfigAuditPrincipal: vi.fn(() => undefined as unknown),
  toAccessContext: vi.fn(async () => ({ userId: 'curator-1', isAdmin: false })),
  tx: [] as string[],
  touchIfStable: vi.fn(),
}));

vi.mock('@server/middlewares/baseApi', () => ({
  baseApi: () => {
    const routes: Record<string, (req: unknown, res: unknown) => unknown> = {};
    const middlewares: ((req: unknown, res: unknown, next: () => unknown) => unknown)[] = [];
    const chain = Object.assign(
      async (req: { method?: string }, res: unknown) => {
        let index = 0;
        const next = async (): Promise<unknown> => {
          const middleware = middlewares[index++];
          if (middleware) return middleware(req, res, next);
          return routes[req.method ?? 'POST']?.(req, res);
        };
        return next();
      },
      {
        use: (fn: (req: unknown, res: unknown, next: () => unknown) => unknown) => (middlewares.push(fn), chain),
        get: (...fns: ((req: unknown, res: unknown) => unknown)[]) => ((routes.GET = fns[fns.length - 1]), chain),
        post: (...fns: ((req: unknown, res: unknown) => unknown)[]) => ((routes.POST = fns[fns.length - 1]), chain),
      }
    );
    return chain;
  },
}));
vi.mock('@bike4mind/server-utils/middlewares/featureFlag', () => ({
  requireFeatureEnabled: () => (_req: unknown, _res: unknown, next: () => unknown) => next(),
}));
vi.mock('@bike4mind/server-utils/dataLakes/dataLakeScopes', () => ({ DATA_LAKE_WRITE_SCOPES: [] }));
vi.mock('@bike4mind/services', () => ({
  dataLakeService: { applyCorpusAction: h.applyCorpusAction },
}));
vi.mock('@bike4mind/database', () => ({
  memoryLedgerRepository: { markSourceShredded: vi.fn().mockResolvedValue(0) },
  adminSettingsRepository: {},
  dataLakeAccessGrantRepository: {},
  dataLakeCorpusActionRepository: {},
  dataLakeFindingRepository: {},
  dataLakeRepository: { touchIfStable: h.touchIfStable, findByDatalakeTags: vi.fn().mockResolvedValue([]) },
  fabFileRepository: { setOwnerOrganizationIfUnchanged: vi.fn().mockResolvedValue(true) },
  userRepository: {
    findById: vi.fn().mockResolvedValue(null),
    incrementCurrentStorage: vi.fn().mockResolvedValue(undefined),
  },
  organizationRepository: {
    findById: vi.fn().mockResolvedValue(null),
    incrementCurrentStorage: vi.fn().mockResolvedValue(undefined),
  },
  lakeMembershipRemovalRepository: {},
  scopedSettingsRepository: {},
  withTransaction: async (fn: () => Promise<unknown>) => {
    h.tx.push('enter');
    const out = await fn();
    h.tx.push('exit');
    return out;
  },
}));
vi.mock('@bike4mind/server-utils/dataLakes/toAccessContext', () => ({ toAccessContext: h.toAccessContext }));
vi.mock('@bike4mind/server-utils/dataLakes/lakeConfigAuditDb', () => ({ lakeConfigAuditDb: {} }));
vi.mock('@server/dataLakes/lakeConfigAuditPrincipal', () => ({
  lakeConfigAuditPrincipal: h.lakeConfigAuditPrincipal,
}));

import { MCP_KEY_LAKE_JOIN_REFUSED } from '@server/dataLakes/mcpKeyLakeJoin';
import handler from '../[findingId]/corpus-action';

const invoke = (body: Record<string, unknown>, apiKeyInfo?: Record<string, unknown>) => {
  const json = vi.fn();
  const res = { json, status: vi.fn(() => ({ json })) };
  return {
    json,
    done: (handler as unknown as (req: unknown, res: unknown) => Promise<void>)(
      { method: 'POST', query: { id: 'lake1', findingId: 'f1' }, body, user: { id: 'curator-1' }, apiKeyInfo },
      res
    ),
  };
};

beforeEach(() => {
  vi.clearAllMocks();
  h.tx.length = 0;
  h.touchIfStable.mockImplementation(async () => (h.tx.push('touch'), true));
  h.applyCorpusAction.mockResolvedValue({ lakeId: 'lake1', action: 'merge', findingId: 'f1', targets: [], detail: {} });
});

describe('POST /api/data-lakes/[id]/findings/[findingId]/corpus-action (#3046)', () => {
  it('passes a merge through to the service with the lake and finding from the path', async () => {
    const { done, json } = invoke({ action: 'merge', keepFabFileId: 'a', retireFabFileIds: ['b'] });
    await done;

    expect(h.applyCorpusAction).toHaveBeenCalledWith(
      expect.objectContaining({ userId: 'curator-1' }),
      'lake1',
      'f1',
      expect.objectContaining({ action: 'merge', keepFabFileId: 'a', retireFabFileIds: ['b'] }),
      expect.anything()
    );
    expect(json).toHaveBeenCalledWith({ data: expect.objectContaining({ action: 'merge' }) });
  });

  it('wires the restore-record repository, without which a merge has no Undo', async () => {
    const { done } = invoke({ action: 'merge', keepFabFileId: 'a', retireFabFileIds: ['b'] });
    await done;

    const deps = h.applyCorpusAction.mock.calls[0][4] as { db: Record<string, unknown> };
    expect(deps.db).toHaveProperty('lakeMembershipRemovals');
    expect(deps.db).toHaveProperty('dataLakeCorpusActions');
  });

  it('attaches the API-key principal so a key-driven action is not recorded as the human', async () => {
    h.lakeConfigAuditPrincipal.mockReturnValueOnce({
      principalKind: 'api-key',
      principalId: 'key-1',
      onBehalfOfUserId: 'curator-1',
    });
    const { done } = invoke({ action: 'supersede', keepFabFileId: 'a', retireFabFileId: 'b' });
    await done;

    expect(h.applyCorpusAction.mock.calls[0][0]).toMatchObject({
      auditPrincipal: { principalKind: 'api-key', principalId: 'key-1' },
    });
  });

  it('rejects an unknown action rather than passing it down', async () => {
    const { done } = invoke({ action: 'delete-everything', fabFileId: 'a' });
    await expect(done).rejects.toThrow();
    expect(h.applyCorpusAction).not.toHaveBeenCalled();
  });

  it('rejects a merge that retires nothing', async () => {
    const { done } = invoke({ action: 'merge', keepFabFileId: 'a', retireFabFileIds: [] });
    await expect(done).rejects.toThrow();
    expect(h.applyCorpusAction).not.toHaveBeenCalled();
  });

  it('accepts a retag that clears every tag, since the body is the complete desired set', async () => {
    h.applyCorpusAction.mockResolvedValue({
      lakeId: 'lake1',
      action: 'retag',
      findingId: 'f1',
      targets: [],
      detail: {},
    });
    const { done } = invoke({ action: 'retag', fabFileId: 'a', tags: [] });
    await done;

    expect(h.applyCorpusAction).toHaveBeenCalledWith(
      expect.anything(),
      'lake1',
      'f1',
      expect.objectContaining({ action: 'retag', tags: [] }),
      expect.anything()
    );
  });
});

describe('corpus-action for an MCP key', () => {
  const mcpKey = { keyId: 'k', exposureCeiling: 'private' };

  it('refuses a retag before the service', async () => {
    await expect(invoke({ action: 'retag', fabFileId: 'a', tags: ['acme:legal'] }, mcpKey).done).rejects.toMatchObject({
      statusCode: 403,
      message: MCP_KEY_LAKE_JOIN_REFUSED,
    });
    expect(h.applyCorpusAction).not.toHaveBeenCalled();
  });

  it('still lets it merge', async () => {
    await invoke({ action: 'merge', keepFabFileId: 'a', retireFabFileIds: ['b'] }, mcpKey).done;
    expect(h.applyCorpusAction).toHaveBeenCalledTimes(1);
  });
});

describe('corpus-action serialization against a concurrent revoke', () => {
  const merge = { action: 'merge', keepFabFileId: 'a', retireFabFileIds: ['b'] };

  it('runs the action inside the transaction and touches the lake last', async () => {
    h.applyCorpusAction.mockImplementation(async () => {
      h.tx.push('apply');
      return { lakeId: 'lake1', action: 'merge', findingId: 'f1', targets: [], detail: {} };
    });

    await invoke(merge).done;

    expect(h.tx).toEqual(['enter', 'apply', 'touch', 'exit']);
    expect(h.touchIfStable).toHaveBeenCalledWith('lake1');
  });

  it('touches the lake the service gated, not the path id', async () => {
    h.applyCorpusAction.mockResolvedValue({
      lakeId: 'lake-from-service',
      action: 'merge',
      findingId: 'f1',
      targets: [],
      detail: {},
    });

    await invoke(merge).done;

    expect(h.touchIfStable).toHaveBeenCalledTimes(1);
    expect(h.touchIfStable).toHaveBeenCalledWith('lake-from-service');
  });

  it('does not touch the lake when the action is refused', async () => {
    h.applyCorpusAction.mockRejectedValue(new Error("You do not have permission to change this data lake's corpus"));

    await expect(invoke(merge).done).rejects.toThrow(/permission/);

    expect(h.touchIfStable).not.toHaveBeenCalled();
  });
});
