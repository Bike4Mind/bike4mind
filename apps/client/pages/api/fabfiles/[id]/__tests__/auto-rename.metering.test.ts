// @vitest-environment node
/**
 * POST /api/fabfiles/{id}/auto-rename runs the operations model on the platform key, so it must
 * hold credits before the provider call and settle the reported usage after. The real
 * meterPlatformCompletion + reserveRequestCredits run; only the credit store is faked.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createMocks } from 'node-mocks-http';
import { DAILY_FREE_LIMIT_REACHED_ERROR_CODE, TooManyRequestsError, insufficientCreditsError } from '@bike4mind/common';

const { quotaAdmission, quotaRelease } = vi.hoisted(() => {
  const release = vi.fn().mockResolvedValue(undefined);
  return { quotaAdmission: vi.fn().mockResolvedValue({ release }), quotaRelease: release };
});
vi.mock('@bike4mind/server-utils/utils/untrustedCompletionQuota', () => ({ admitRequestCompletion: quotaAdmission }));

const m = vi.hoisted(() => ({
  enforce: true,
  hold: vi.fn(),
  release: vi.fn(),
  settleHold: vi.fn(),
  record: vi.fn(async () => undefined),
  complete: vi.fn(),
}));

vi.mock('@server/middlewares/baseApi', () => ({
  baseApi: () => {
    type Mw = (req: unknown, res: unknown, next: () => void) => unknown;
    const handlers: Mw[] = [];
    const api = {
      use: (mw: Mw) => (handlers.push(mw), api),
      post: (h: Mw) => async (req: unknown, res: unknown) => {
        for (const mw of [...handlers, h]) {
          let advanced = false;
          await mw(req, res, () => {
            advanced = true;
          });
          if (!advanced) return;
        }
      },
    };
    return api;
  },
}));
vi.mock('@server/middlewares/asyncHandler', () => ({ asyncHandler: (fn: unknown) => fn }));
vi.mock('@bike4mind/database', async () => ({
  ...(await import('@bike4mind/server-utils/__tests__/pendingCreditHoldFake')).pendingCreditHoldFake,
  FabFile: {
    findById: () => ({
      where: async () => ({
        id: 'f1',
        _id: 'f1',
        fileName: 'notes.txt',
        mimeType: 'text/plain',
        filePath: 'files/u1/notes.txt',
      }),
    }),
    findOne: () => ({ lean: async () => null }),
  },
  adminSettingsRepository: {},
  usageEventRepository: { record: m.record },
  creditTransactionRepository: {},
  organizationRepository: {},
  userRepository: {},
}));
vi.mock('@bike4mind/utils', async importOriginal => ({
  ...(await importOriginal<typeof import('@bike4mind/utils')>()),
  getSettingsMap: async () => ({}),
  getSettingsValue: (name: string) => (name === 'enforceCredits' ? m.enforce : undefined),
}));
vi.mock('@bike4mind/utils/settings', async importOriginal => ({
  ...(await importOriginal<typeof import('@bike4mind/utils/settings')>()),
  getSettingsMap: async () => ({}),
  getSettingsValue: (name: string) => (name === 'enforceCredits' ? m.enforce : undefined),
}));
vi.mock('@bike4mind/database/models/infra/ops/AdminSettingsModel', () => ({ adminSettingsRepository: {} }));
vi.mock('@bike4mind/services', async () => ({
  meterCompletionBackend: (await vi.importActual<typeof import('@bike4mind/services')>('@bike4mind/services'))
    .meterCompletionBackend,
  creditService: {
    holdCredits: m.hold,
    releaseCreditHold: m.release,
    settleCreditHold: m.settleHold,
    assertSpendNotFrozen: async () => undefined,
  },
  organizationService: {},
  latchUsage: (u: Record<string, number>, info?: Record<string, number>) => {
    if (info?.inputTokens) u.inputTokens = info.inputTokens;
    if (info?.outputTokens) u.outputTokens = info.outputTokens;
  },
}));
vi.mock('@bike4mind/services/llm/modelAdmission', () => ({
  loadModelConfigurations: async () => [],
  createModelAdmission: () => ({ admits: async () => true, assert: async () => undefined }),
}));
vi.mock('@bike4mind/services/cliCompletions', () => ({ estimateInputTokens: () => 1000 }));
vi.mock('@bike4mind/server-utils/entitlements/index', () => ({ getUserEntitlements: vi.fn() }));
vi.mock('@bike4mind/server-utils/utils/storage/index', () => ({
  getFilesStorage: () => ({ getSignedUrl: async () => 'https://s/x' }),
}));
vi.mock('@bike4mind/server-utils/services/operationsModelService', () => ({
  OperationsModelService: {
    getOperationsModel: async () => ({
      modelId: 'ops-model',
      modelInfo: { id: 'ops-model', backend: 'openai', pricing: { 200_000: { input: 1e-6, output: 2e-6 } } },
      llm: { complete: m.complete },
    }),
  },
}));

const { default: handler } = await import('@pages/api/fabfiles/[id]/auto-rename');

async function call() {
  const { req, res } = createMocks({ method: 'POST', query: { id: '65a000000000000000000001' } });
  Object.assign(req, { user: { id: 'u1' }, ability: { can: () => true }, logger: console });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- the stubbed router's param type is loose
  await (handler as any)(req, res);
  return res;
}

beforeEach(() => {
  vi.clearAllMocks();
  m.enforce = true;
  vi.stubGlobal('fetch', async () => new Response('quarterly revenue notes'));
  m.hold.mockResolvedValue({ ownerId: 'u1', ownerType: 'user', reservedCredits: 50 });
  m.settleHold.mockImplementation(async (_hold, credits: number) => credits);
  m.complete.mockImplementation(async (_model, _messages, _opts, cb) => {
    await cb(['quarterly-revenue-notes']);
    await cb([null], { inputTokens: 200, outputTokens: 10 });
  });
});

describe('POST /api/fabfiles/{id}/auto-rename metering', () => {
  it('refuses a zero-credit caller with 422 and never calls the provider', async () => {
    m.hold.mockRejectedValue(insufficientCreditsError('You do not have enough credits.'));

    await expect(call()).rejects.toMatchObject({ statusCode: 422 });
    expect(m.complete).not.toHaveBeenCalled();
  });

  it('surfaces the free-tier daily cap as its 429 instead of a 400', async () => {
    m.hold.mockRejectedValue(
      new TooManyRequestsError('Daily free-tier credit limit reached. Try again tomorrow.', {
        errorCode: DAILY_FREE_LIMIT_REACHED_ERROR_CODE,
        retryAfter: 3600,
      })
    );

    await expect(call()).rejects.toMatchObject({ statusCode: 429 });
    expect(m.complete).not.toHaveBeenCalled();
  });

  it('charges a funded caller the priced usage once', async () => {
    const res = await call();

    expect(res._getStatusCode()).toBe(200);
    expect(m.hold).toHaveBeenCalledBefore(m.complete);
    expect(m.record).toHaveBeenCalledOnce();
    expect(m.record).toHaveBeenCalledWith(
      expect.objectContaining({
        model: 'ops-model',
        provider: 'openai',
        costUsd: expect.closeTo(200 * 1e-6 + 10 * 2e-6, 12),
        inputTokens: 200,
        outputTokens: 10,
      })
    );
    expect(m.settleHold).toHaveBeenCalledOnce();
  });

  it('refunds the hold when the provider throws', async () => {
    m.complete.mockRejectedValue(new Error('provider down'));

    await expect(call()).rejects.toMatchObject({ statusCode: 400 });
    expect(m.release).toHaveBeenCalledOnce();
    expect(m.settleHold).not.toHaveBeenCalled();
  });

  it('runs without any hold when credits are not enforced', async () => {
    m.enforce = false;

    const res = await call();

    expect(res._getStatusCode()).toBe(200);
    expect(m.hold).not.toHaveBeenCalled();
    expect(m.settleHold).not.toHaveBeenCalled();
  });
});

it('enforces the API completion quota before invoking the model', async () => {
  const refusal = new Error('completion quota exhausted');
  quotaAdmission.mockRejectedValueOnce(refusal);
  await expect(call()).rejects.toBe(refusal);
  expect(quotaAdmission).toHaveBeenCalledWith(expect.objectContaining({ user: expect.any(Object) }), {
    holdSlot: true,
  });
  expect(m.complete).not.toHaveBeenCalled();
});

it.each(['success', 'failure'] as const)('keeps a timed-out provider slot through late %s', async outcome => {
  vi.useFakeTimers();
  let settle: () => void = () => {};
  m.complete.mockImplementationOnce(
    () =>
      new Promise<void>((resolve, reject) => {
        settle = () => {
          if (outcome === 'failure') reject(new Error('late provider failure'));
          else resolve();
        };
      })
  );
  try {
    const pending = call();
    const rejected = expect(pending).rejects.toMatchObject({ statusCode: 400 });
    await vi.advanceTimersByTimeAsync(30_001);
    await rejected;
    expect(m.complete).toHaveBeenCalledTimes(1);
    expect(quotaRelease).not.toHaveBeenCalled();
    settle();
    await vi.advanceTimersByTimeAsync(1);
    expect(quotaRelease).toHaveBeenCalledTimes(1);
  } finally {
    settle();
    vi.useRealTimers();
  }
});

it.each([false, true])('releases a failed storage response (cancellation rejects: %s)', async cancelFails => {
  const response = new Response('private upstream payload', { status: 403 });
  const cancel = vi.spyOn(response.body!, 'cancel');
  if (cancelFails) cancel.mockRejectedValue(new Error('stream cancellation failed'));
  const read = vi.spyOn(response, 'text');
  vi.stubGlobal('fetch', async () => response);

  await expect(call()).rejects.toMatchObject({
    statusCode: 400,
    message: 'Failed to fetch file content from storage',
  });

  expect(cancel).toHaveBeenCalledOnce();
  expect(read).not.toHaveBeenCalled();
  expect(m.complete).not.toHaveBeenCalled();
});
