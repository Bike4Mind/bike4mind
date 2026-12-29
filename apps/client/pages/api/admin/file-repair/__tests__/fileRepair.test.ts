// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createMocks } from 'node-mocks-http';
import { BadRequestError, TooManyRequestsError } from '@bike4mind/server-utils/utils/errors';

type Handler = (req: unknown, res: unknown) => Promise<void>;

const h = vi.hoisted(() => ({
  get: undefined as Handler | undefined,
  post: undefined as Handler | undefined,
  options: [] as { auth: string; adminPermissions: Record<string, unknown> }[],
  countGroups: vi.fn(),
  findCandidates: vi.fn(),
  claim: vi.fn(),
  restore: vi.fn(),
  findByKey: vi.fn(),
  takeSlot: vi.fn(),
  deleteByKey: vi.fn(),
  send: vi.fn(),
  audit: vi.fn(),
}));

vi.mock('@server/middlewares/adminApi', () => ({
  adminApi: (options: (typeof h.options)[number]) => {
    h.options.push(options);
    return {
      get: (fn: Handler) => {
        h.get = fn;
      },
      post: (fn: Handler) => {
        h.post = fn;
      },
    };
  },
}));
vi.mock('@bike4mind/database', () => ({
  fabFileRepository: {
    countVectorRepairGroups: h.countGroups,
    findVectorRepairRetryCandidates: h.findCandidates,
    claimVectorizeRetry: h.claim,
    restoreVectorizeRetry: h.restore,
  },
  cacheRepository: { findByKey: h.findByKey, tryAddWithinLimitFixedWindow: h.takeSlot, deleteByKey: h.deleteByKey },
}));
vi.mock('@bike4mind/server-utils/utils/sqs', () => ({ sendToQueue: h.send }));
vi.mock('@bike4mind/server-utils/utils/dlqRegistry', () => ({ getSourceQueueUrl: () => 'chunk-queue-url' }));
vi.mock('@bike4mind/server-utils/utils/adminAudit', () => ({
  parseAdminActionReason: (value: unknown) => {
    if (typeof value !== 'string' || value.trim().length < 5) throw new BadRequestError('Reason required');
    return value.trim();
  },
  recordAdminActionFromRequest: h.audit,
}));
vi.mock('@bike4mind/observability', () => ({ Logger: { error: vi.fn(), warn: vi.fn() } }));

import '../index';
import '../retry-group';

const invoke = async (handler: Handler, method: 'GET' | 'POST', body?: Record<string, unknown>) => {
  const { req, res } = createMocks({ method, body });
  (req as unknown as Record<string, unknown>).user = { id: 'admin-1', isAdmin: true };
  await handler(req, res);
  return res._getJSONData();
};
const retry = (body: Record<string, unknown> = { cause: 'database', reason: 'Cause is fixed' }) =>
  invoke(h.post!, 'POST', body);

beforeEach(() => {
  for (const mock of [h.countGroups, h.findCandidates, h.claim, h.restore, h.findByKey, h.takeSlot, h.send, h.audit]) {
    mock.mockReset();
  }
  h.deleteByKey.mockReset();
  h.takeSlot.mockResolvedValue({ success: true, count: 1, expiresAt: new Date(Date.now() + 3_600_000) });
  h.findCandidates.mockResolvedValue([
    { id: 'file-secret-1', userId: 'user-secret-1' },
    { id: 'file-secret-2', userId: 'user-secret-2' },
  ]);
  h.claim.mockResolvedValue({ vectorizeFailureCause: 'database' });
  h.send.mockResolvedValue('message-id');
});

describe('file repair route permissions', () => {
  it('lets support read, and only files:repair or settings:manage retry', () => {
    expect(h.options.map(options => options.adminPermissions)).toEqual([
      { GET: ['support:read', 'files:repair', 'settings:manage'] },
      { POST: ['files:repair', 'settings:manage'] },
    ]);
    expect(h.options.map(options => options.auth)).toEqual(['jwtOnly', 'jwtOnly']);
  });
});

describe('GET /api/admin/file-repair', () => {
  const oldest = new Date('2026-01-01T00:00:00Z');

  it('returns counts by cause and no file identity', async () => {
    h.countGroups.mockResolvedValue([
      { cause: 'database', running: false, gaveUp: false, count: 12, oldestAt: new Date('2026-01-02T00:00:00Z') },
      { cause: 'database', running: false, gaveUp: true, count: 12, oldestAt: oldest },
      { cause: 'stopped', running: true, gaveUp: false, count: 3, oldestAt: oldest },
      { cause: 'credits', running: false, gaveUp: true, count: 7, oldestAt: oldest },
    ]);
    h.findByKey.mockResolvedValue({ expiresAt: new Date('2026-01-03T00:00:00Z') });

    const body = await invoke(h.get!, 'GET');

    expect(body.totals).toEqual({ repairing: 15, readyToRetry: 12, waitingOnOwner: 7 });
    expect(body.groups).toEqual([
      {
        cause: 'database',
        repairing: 12,
        gaveUp: 12,
        ownerMustAct: false,
        oldestAt: oldest.toISOString(),
        retryAvailableAt: '2026-01-03T00:00:00.000Z',
      },
      {
        cause: 'credits',
        repairing: 0,
        gaveUp: 7,
        ownerMustAct: true,
        oldestAt: oldest.toISOString(),
        retryAvailableAt: null,
      },
    ]);
    expect(Object.keys(body).sort()).toEqual(['checkedAt', 'groups', 'totals']);
    expect(h.findCandidates).not.toHaveBeenCalled();
    expect(h.findByKey).toHaveBeenCalledWith('admin-file-repair:database');
    expect(h.findByKey).toHaveBeenCalledTimes(1);
  });

  it('treats a repair claimed within the last 6 hours as running', async () => {
    vi.useFakeTimers({ now: new Date('2026-01-02T12:00:00Z') });
    h.countGroups.mockResolvedValue([]);

    await invoke(h.get!, 'GET');
    vi.useRealTimers();

    expect(h.countGroups).toHaveBeenCalledWith(new Date('2026-01-02T06:00:00Z'));
  });
});

describe('POST /api/admin/file-repair/retry-group', () => {
  it('queues the oldest 500 free of credits, audits the count and returns no file identity', async () => {
    const body = await retry();

    expect(body).toEqual({ retried: 2, failed: 0 });
    expect(h.findCandidates).toHaveBeenCalledWith('database', expect.any(Date), 500);
    expect(h.takeSlot).toHaveBeenCalledWith('admin-file-repair:database', 1, 1, 3_600_000);
    expect(h.claim).toHaveBeenCalledWith('file-secret-1', expect.any(Date), {
      cause: 'database',
      userId: 'user-secret-1',
    });
    expect(h.send).toHaveBeenCalledWith('chunk-queue-url', {
      fabFileId: 'file-secret-1',
      userId: 'user-secret-1',
      repair: true,
      retryAttemptedAt: expect.any(Number),
    });
    expect(h.audit).toHaveBeenNthCalledWith(1, expect.anything(), {
      action: 'ops.file_repair.group_retry_requested',
      target: { kind: 'system', id: 'file-repair', displayName: 'File repair' },
      summary: 'requested a file repair retry (database)',
      reason: 'Cause is fixed',
      details: { cause: 'database', candidateCount: 2 },
    });
    expect(h.audit.mock.invocationCallOrder[0]).toBeLessThan(h.claim.mock.invocationCallOrder[0]);
    expect(h.audit).toHaveBeenNthCalledWith(2, expect.anything(), {
      action: 'ops.file_repair.group_retried',
      target: { kind: 'system', id: 'file-repair', displayName: 'File repair' },
      summary: 'retried 2 files that could not be made searchable (database)',
      reason: 'Cause is fixed',
      details: { cause: 'database', fileCount: 2, failed: 0 },
    });
  });

  it.each([
    ['an owner-only cause', { cause: 'credits', reason: 'Cause is fixed' }],
    ['an unknown cause', { cause: 'nope', reason: 'Cause is fixed' }],
    ['a missing reason', { cause: 'database' }],
  ])('refuses %s before touching anything', async (_name, input) => {
    await expect(retry(input)).rejects.toThrow();

    expect(h.takeSlot).not.toHaveBeenCalled();
    expect(h.claim).not.toHaveBeenCalled();
  });

  it('refuses a second retry of the group within the hour', async () => {
    h.takeSlot.mockResolvedValue({ success: false, count: 1, expiresAt: new Date(Date.now() + 60_000) });

    await expect(retry()).rejects.toBeInstanceOf(TooManyRequestsError);
    expect(h.claim).not.toHaveBeenCalled();
  });

  it('queues every listed file and keeps the slot when only some fail', async () => {
    h.findCandidates.mockResolvedValue(Array.from({ length: 25 }, (_, i) => ({ id: `f${i}`, userId: 'u' })));
    h.send.mockRejectedValueOnce(new Error('sqs down'));

    expect(await retry()).toEqual({ retried: 24, failed: 1 });

    expect(h.send).toHaveBeenCalledTimes(25);
    expect(h.deleteByKey).not.toHaveBeenCalled();
    expect(h.audit.mock.calls[1][1].details).toEqual({ cause: 'database', fileCount: 24, failed: 1 });
  });

  it('fails and gives the slot back when every listed file was claimed elsewhere', async () => {
    h.claim.mockResolvedValue(null);

    await expect(retry()).rejects.toBeInstanceOf(BadRequestError);

    expect(h.deleteByKey).toHaveBeenCalledWith('admin-file-repair:database');
    expect(h.audit).toHaveBeenCalledTimes(1);
  });

  it('does not use the hourly slot when there is nothing to retry', async () => {
    h.findCandidates.mockResolvedValue([]);

    await expect(retry()).rejects.toBeInstanceOf(BadRequestError);
    expect(h.takeSlot).not.toHaveBeenCalled();
  });

  it('skips a candidate that no longer matches the group and restores one that could not be queued', async () => {
    h.claim.mockResolvedValueOnce(null);
    h.send.mockRejectedValue(new Error('sqs down'));

    await expect(retry()).rejects.toThrow('No file could be queued');

    expect(h.send).toHaveBeenCalledTimes(1);
    expect(h.restore).toHaveBeenCalledTimes(1);
    expect(h.restore).toHaveBeenCalledWith('file-secret-2', expect.any(Date), { vectorizeFailureCause: 'database' });
    expect(h.deleteByKey).toHaveBeenCalledWith('admin-file-repair:database');
    expect(h.audit).toHaveBeenCalledTimes(1);
  });

  it('releases the slot without claiming files when the request cannot be audited', async () => {
    h.audit.mockRejectedValueOnce(new Error('audit unavailable'));

    await expect(retry()).rejects.toThrow('audit unavailable');

    expect(h.claim).not.toHaveBeenCalled();
    expect(h.send).not.toHaveBeenCalled();
    expect(h.deleteByKey).toHaveBeenCalledWith('admin-file-repair:database');
  });
});
