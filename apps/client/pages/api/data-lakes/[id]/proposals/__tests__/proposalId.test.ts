import { describe, it, expect, vi, beforeEach } from 'vitest';

const LAKE = { id: 'lake1', datalakeTag: 'datalake:lake1', createdByUserId: 'creator-1' };

const h = vi.hoisted(() => ({
  // Order log: 'enter'/'exit' bracket the transaction, other entries are pushed by the stubs inside it.
  tx: [] as string[],
  touchIfStable: vi.fn(),
  assertLakeAccessById: vi.fn(),
  approveDataLakeProposal: vi.fn(),
  declineDataLakeProposal: vi.fn(),
  restoreDataLakeProposal: vi.fn(),
  findById: vi.fn(),
  toAccessContext: vi.fn(async () => ({ userId: 'creator-1', isAdmin: false })),
  admitProposedSource: vi.fn(),
}));

vi.mock('@server/middlewares/baseApi', () => ({
  baseApi: () => {
    const routes: Record<string, (req: unknown, res: unknown) => unknown> = {};
    const chain = Object.assign((req: { method?: string }, res: unknown) => routes[req.method ?? 'GET']?.(req, res), {
      use: () => chain,
      post: (...fns: ((req: unknown, res: unknown) => unknown)[]) => ((routes.POST = fns[fns.length - 1]), chain),
    });
    return chain;
  },
}));
vi.mock('@bike4mind/server-utils/middlewares/featureFlag', () => ({ requireFeatureEnabled: () => () => {} }));
vi.mock('@bike4mind/services', () => ({
  dataLakeService: {
    assertLakeAccessById: h.assertLakeAccessById,
    approveDataLakeProposal: h.approveDataLakeProposal,
    declineDataLakeProposal: h.declineDataLakeProposal,
    restoreDataLakeProposal: h.restoreDataLakeProposal,
  },
}));
vi.mock('@bike4mind/database', () => ({
  withTransaction: async (fn: () => unknown) => {
    h.tx.push('enter');
    try {
      return await fn();
    } finally {
      h.tx.push('exit');
    }
  },
  dataLakeRepository: { touchIfStable: h.touchIfStable },
  dataLakeAccessGrantRepository: {},
  dataLakeProposalRepository: { findById: h.findById },
  lakeConfigChangeEventRepository: {},
  adminSettingsRepository: {},
}));
// Modules that import these from the subpath have to see the same mocks as the root importers.
vi.mock('@bike4mind/database/models/infra/ops/AdminSettingsModel', async () => {
  const root = await import('@bike4mind/database');
  return {
    adminSettingsRepository: root.adminSettingsRepository,
  };
});
vi.mock('@bike4mind/database/models/ai/LakeConfigChangeEventModel', async () => {
  const root = await import('@bike4mind/database');
  return {
    lakeConfigChangeEventRepository: root.lakeConfigChangeEventRepository,
  };
});
vi.mock('@bike4mind/server-utils/dataLakes/toAccessContext', () => ({ toAccessContext: h.toAccessContext }));
vi.mock('@bike4mind/server-utils/dataLakes/proposalAdmissionDeps', () => ({
  admitProposedSource: h.admitProposedSource,
}));

import handler from '../[proposalId]';

const makeReq = (body: Record<string, unknown>) => ({
  method: 'POST',
  query: { id: 'lake1', proposalId: 'prop-1' },
  body,
  user: { id: 'creator-1', name: 'Casey Creator' },
  logger: { warn: vi.fn(), error: vi.fn() },
});

const makeRes = () => {
  const json = vi.fn();
  return { res: { json, status: vi.fn(() => ({ json })) } as never, json };
};

beforeEach(() => {
  vi.clearAllMocks();
  h.tx.length = 0;
  h.assertLakeAccessById.mockResolvedValue(LAKE);
  h.findById.mockResolvedValue({ id: 'prop-1', dataLakeId: 'lake1' });
  // Mirrors the service's shape: gate-and-claim inside `serializeClaim`, the admission after it.
  h.approveDataLakeProposal.mockImplementation(
    async (
      _id: string,
      _actor: unknown,
      adapters: { serializeClaim: (claim: () => Promise<{ lake: typeof LAKE }>) => Promise<unknown> }
    ) => {
      await adapters.serializeClaim(async () => {
        h.tx.push('claim');
        return { lake: LAKE };
      });
      h.tx.push('admit');
      return { proposal: { id: 'prop-1', status: 'approved' }, fabFile: { id: 'file-9', fileName: 'Report' } };
    }
  );
  h.declineDataLakeProposal.mockResolvedValue({ id: 'prop-1', status: 'declined' });
  h.restoreDataLakeProposal.mockResolvedValue({ id: 'prop-1', status: 'pending' });
});

describe('POST /api/data-lakes/:id/proposals/:proposalId', () => {
  it('approves through the service, wiring the ordinary ingestion door', async () => {
    const { res, json } = makeRes();

    await handler(makeReq({ decision: 'approve' }) as never, res);

    expect(h.approveDataLakeProposal).toHaveBeenCalledWith(
      'prop-1',
      expect.objectContaining({ userId: 'creator-1' }),
      expect.objectContaining({ admitSource: h.admitProposedSource }),
      { approverName: 'Casey Creator' }
    );
    expect(json).toHaveBeenCalledWith({
      data: { id: 'prop-1', status: 'approved' },
      fabFile: { id: 'file-9', fileName: 'Report' },
    });
  });

  // A session write needs no override, but an API-key caller must be attributed to the KEY, not
  // silently folded into the creator's own identity - deleting this wiring would still pass every
  // other assertion in this file.
  it('attaches auditPrincipal for an API-key caller, so the write is attributed to the key', async () => {
    const { res } = makeRes();
    const req = { ...makeReq({ decision: 'approve' }), apiKeyInfo: { keyId: 'key-1' } };

    await handler(req as never, res);

    expect(h.approveDataLakeProposal).toHaveBeenCalledWith(
      'prop-1',
      expect.objectContaining({ auditPrincipal: expect.objectContaining({ principalKind: 'apiKey' }) }),
      expect.anything(),
      expect.anything()
    );
  });

  it('declines with the reviewer reason and admits nothing', async () => {
    const { res, json } = makeRes();

    await handler(makeReq({ decision: 'decline', reason: 'paywalled' }) as never, res);

    expect(h.declineDataLakeProposal).toHaveBeenCalledWith(
      'prop-1',
      expect.objectContaining({ userId: 'creator-1' }),
      { reason: 'paywalled' },
      expect.anything()
    );
    expect(h.approveDataLakeProposal).not.toHaveBeenCalled();
    expect(json).toHaveBeenCalledWith({ data: { id: 'prop-1', status: 'declined' } });
  });

  it('restores a declined proposal through the service and admits nothing', async () => {
    const { res, json } = makeRes();

    await handler(makeReq({ decision: 'restore' }) as never, res);

    expect(h.restoreDataLakeProposal).toHaveBeenCalledWith(
      'prop-1',
      expect.objectContaining({ userId: 'creator-1' }),
      expect.anything()
    );
    expect(h.approveDataLakeProposal).not.toHaveBeenCalled();
    expect(json).toHaveBeenCalledWith({ data: { id: 'prop-1', status: 'pending' } });
  });

  it('strips undeclared fields from the approved proposal and the admitted file', async () => {
    h.approveDataLakeProposal.mockResolvedValue({
      proposal: {
        id: 'prop-1',
        status: 'approved',
        textHash: 'digest',
        _id: 'raw-object-id',
        __v: 7,
        notInSchema: 'secret',
      },
      fabFile: { id: 'file-9', fileName: 'Report', userId: 'creator-1', notInSchema: 'secret' },
    });
    const { res, json } = makeRes();

    await handler(makeReq({ decision: 'approve' }) as never, res);

    expect(json).toHaveBeenCalledWith({
      data: { id: 'prop-1', status: 'approved' },
      fabFile: { id: 'file-9', fileName: 'Report' },
    });
  });

  it('strips undeclared fields from the declined proposal', async () => {
    h.declineDataLakeProposal.mockResolvedValue({
      id: 'prop-1',
      status: 'declined',
      textHash: 'digest',
      _id: 'raw-object-id',
      __v: 7,
      notInSchema: 'secret',
    });
    const { res, json } = makeRes();

    await handler(makeReq({ decision: 'decline', reason: 'paywalled' }) as never, res);

    expect(json).toHaveBeenCalledWith({ data: { id: 'prop-1', status: 'declined' } });
  });

  it('strips undeclared fields from the restored proposal', async () => {
    h.restoreDataLakeProposal.mockResolvedValue({
      id: 'prop-1',
      status: 'pending',
      textHash: 'digest',
      _id: 'raw-object-id',
      __v: 7,
      notInSchema: 'secret',
    });
    const { res, json } = makeRes();

    await handler(makeReq({ decision: 'restore' }) as never, res);

    expect(json).toHaveBeenCalledWith({ data: { id: 'prop-1', status: 'pending' } });
  });

  it('404s a proposal that belongs to another lake, so managing one lake cannot rule on another', async () => {
    h.findById.mockResolvedValue({ id: 'prop-1', dataLakeId: 'lake-other' });
    const { res } = makeRes();

    await expect(handler(makeReq({ decision: 'approve' }) as never, res)).rejects.toThrow(/Proposal not found/);
    expect(h.tx).not.toContain('claim');
    expect(h.tx).not.toContain('admit');
    expect(h.touchIfStable).not.toHaveBeenCalled();
  });

  it('404s an unknown proposal', async () => {
    h.findById.mockResolvedValue(null);
    const { res } = makeRes();

    await expect(handler(makeReq({ decision: 'approve' }) as never, res)).rejects.toThrow(/Proposal not found/);
  });

  it('rejects a decision the queue does not have - there is no auto-approve verb', async () => {
    const { res } = makeRes();

    await expect(handler(makeReq({ decision: 'auto_approve' }) as never, res)).rejects.toThrow();
    expect(h.approveDataLakeProposal).not.toHaveBeenCalled();
    expect(h.declineDataLakeProposal).not.toHaveBeenCalled();
  });

  it.each([
    ['decline', 'declineDataLakeProposal'],
    ['restore', 'restoreDataLakeProposal'],
  ] as const)(
    '%s: runs the gates and the write inside one transaction, then touches the resolved lake last',
    async (decision, writeFn) => {
      h.assertLakeAccessById.mockImplementation(async () => {
        h.tx.push('gate');
        return LAKE;
      });
      h[writeFn].mockImplementation(async () => {
        h.tx.push('write');
        return { id: 'prop-1' };
      });
      h.touchIfStable.mockImplementation(async () => {
        h.tx.push('touch');
        return true;
      });

      await handler(makeReq({ decision }) as never, makeRes().res);

      expect(h.tx).toEqual(['enter', 'gate', 'write', 'touch', 'exit']);
      expect(h.touchIfStable).toHaveBeenCalledWith(LAKE.id);
    }
  );

  it.each(['decline', 'restore'] as const)(
    '%s: neither writes nor touches when the belongs-to check fails',
    async decision => {
      h.findById.mockResolvedValue({ id: 'prop-1', dataLakeId: 'lake-other' });

      await expect(handler(makeReq({ decision }) as never, makeRes().res)).rejects.toThrow(/Proposal not found/);
      expect(h.declineDataLakeProposal).not.toHaveBeenCalled();
      expect(h.restoreDataLakeProposal).not.toHaveBeenCalled();
      expect(h.touchIfStable).not.toHaveBeenCalled();
    }
  );

  it('approve serializes the gate and claim with a lake touch, and admits only after commit', async () => {
    h.assertLakeAccessById.mockImplementation(async () => {
      h.tx.push('gate');
      return LAKE;
    });
    h.touchIfStable.mockImplementation(async () => {
      h.tx.push('touch');
      return true;
    });

    await handler(makeReq({ decision: 'approve' }) as never, makeRes().res);

    expect(h.tx).toEqual(['enter', 'gate', 'claim', 'touch', 'exit', 'admit']);
    expect(h.touchIfStable).toHaveBeenCalledWith(LAKE.id);
  });
});
