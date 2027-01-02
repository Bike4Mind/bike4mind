import { ForbiddenError, ProviderQuotaExhaustedError } from '@bike4mind/utils';
import { createModelAdmission } from '@bike4mind/server-utils/billing/meterPlatformCompletion';
vi.mock('@bike4mind/server-utils/billing/meterPlatformCompletion', () => ({
  createModelAdmission: vi.fn(async () => ({
    assert: vi.fn(async (_modelId: string) => {}),
    admits: vi.fn(async (_modelId: string) => true),
  })),
}));

import { CREDITS_PER_USD_COST, CreditHolderType, isZodError } from '@bike4mind/common';
import { adminSettingsRepository, cacheRepository } from '@bike4mind/database';
import { createMocks } from 'node-mocks-http';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const {
  getEffectiveApiKeyWithSource,
  deductCredits,
  estimateMusicCredits,
  generate,
  getSettingsValue,
  getSettingsMap,
  findById,
  orgFindById,
  userIncrement,
  orgIncrement,
  recordUsage,
  saveGeneratedAssetToFiles,
  pendingHolds,
  settlementDraw,
} = vi.hoisted(() => ({
  getEffectiveApiKeyWithSource: vi.fn(),
  deductCredits: vi.fn(),
  estimateMusicCredits: vi.fn(),
  generate: vi.fn(),
  getSettingsValue: vi.fn(),
  getSettingsMap: vi.fn(),
  findById: vi.fn(),
  orgFindById: vi.fn(),
  userIncrement: vi.fn(),
  orgIncrement: vi.fn(),
  recordUsage: vi.fn(),
  saveGeneratedAssetToFiles: vi.fn(),
  pendingHolds: new Map<string, { settledCredits?: number }>(),
  settlementDraw: vi.fn(),
}));

// The real stochastic rounding, with its draw pinned so the settled amount is assertable.
vi.mock('@bike4mind/common', async importActual => {
  const actual = await importActual<typeof import('@bike4mind/common')>();
  return {
    ...actual,
    usdToCreditsStochastic: (usd: number) => actual.usdToCreditsStochastic(usd, () => settlementDraw()),
  };
});

// Contract-adapter mock: stands in for the nextRouteForContract prelude, running
// the contract's own request schema into `req.validated` (so body validation stays
// under test), then routes by req.method. A thrown ZodError maps to 422 (mirroring
// the real errorHandler), any other thrown error to its statusCode or 500.
vi.mock('@server/middlewares/defineNextRoute', () => ({
  nextRouteForContract: (contract: { request: { parse: (body: unknown) => unknown } }) => {
    const h: Record<string, (req: unknown, res: unknown) => unknown> = {};
    const chain = Object.assign(
      async (req: unknown, res: unknown) => {
        try {
          const route = h[(req as { method?: string }).method ?? 'GET'];
          if (!route) return;
          (req as { validated?: unknown }).validated = contract.request.parse((req as { body?: unknown }).body);
          return await route(req, res);
        } catch (err) {
          const status = isZodError(err)
            ? 422
            : typeof (err as { statusCode?: number })?.statusCode === 'number'
              ? (err as { statusCode: number }).statusCode
              : 500;
          (res as { status: (n: number) => { json: (b: unknown) => void } })
            .status(status)
            .json({ error: (err as Error)?.message });
        }
      },
      {
        use: () => chain,
        post: (...fns: ((req: unknown, res: unknown) => unknown)[]) => ((h.POST = fns[fns.length - 1]), chain),
      }
    );
    return chain;
  },
}));

vi.mock('@bike4mind/server-utils/utils/errors', () => ({
  BadRequestError: class BadRequestError extends Error {
    statusCode = 400;
  },
}));
vi.mock('@bike4mind/database', () => ({
  spendFreezeRepository: { findActiveForSubject: async () => null },
  warmExchangeAttribution: async () => undefined,
  apiKeyRepository: {},
  cacheRepository: { sentinel: 'cacheRepository' },
  adminSettingsRepository: { sentinel: 'adminSettingsRepository' },
  creditTransactionRepository: {},
  organizationRepository: {
    findById: (...a: unknown[]) => orgFindById(...a),
    incrementCredits: (...a: unknown[]) => orgIncrement(...a),
  },
  pendingCreditHoldRepository: {
    record: async (hold: object) => {
      pendingHolds.set('hold-1', { ...hold });
      return { ...hold, id: 'hold-1' };
    },
    claim: async (id: string) => {
      const hold = pendingHolds.get(id);
      if (!hold || hold.settledCredits !== undefined) return null;
      pendingHolds.delete(id);
      return { ...hold, id };
    },
    markSettled: async (id: string, settledCredits: number) => {
      const hold = pendingHolds.get(id);
      if (!hold || hold.settledCredits !== undefined) return false;
      pendingHolds.set(id, { ...hold, settledCredits });
      return true;
    },
    findSettlement: async (id: string) => pendingHolds.get(id)?.settledCredits ?? null,
  },
  withTransaction: async <T>(fn: () => Promise<T>): Promise<T> => {
    const snapshot = new Map(pendingHolds);
    try {
      return await fn();
    } catch (error) {
      pendingHolds.clear();
      for (const [id, hold] of snapshot) pendingHolds.set(id, hold);
      throw error;
    }
  },
  usageEventRepository: { record: (...a: unknown[]) => recordUsage(...a) },
  userRepository: {
    findById: (...a: unknown[]) => findById(...a),
    incrementCredits: (...a: unknown[]) => userIncrement(...a),
  },
  // No samples and no settings rows: the spend cap reads defaults and never refuses here.
  newAccountSpendCapAdapters: {
    adminSettings: { findAll: async () => [], findBySettingNames: async () => [] },
    personalSpendSince: async () => [],
  },
}));
// Modules that import these from the subpath have to see the same mocks as the root importers.
vi.mock('@bike4mind/database/models/infra/admin/OrganizationModel', () => ({
  organizationRepository: { findMembershipOrgIds: async () => ['orgSeat'] },
}));
vi.mock('@bike4mind/database/models/infra/ops/CacheModel', async () => {
  const root = await import('@bike4mind/database');
  return {
    cacheRepository: root.cacheRepository,
  };
});
vi.mock('@bike4mind/database/models/billing/newAccountSpendCapAdapters', async () => {
  const root = await import('@bike4mind/database');
  return {
    newAccountSpendCapAdapters: root.newAccountSpendCapAdapters,
  };
});
vi.mock('@bike4mind/database/models/infra/ops/AdminSettingsModel', async () => {
  const root = await import('@bike4mind/database');
  return {
    adminSettingsRepository: root.adminSettingsRepository,
  };
});
// Keep the real pure cap helper and the real membership predicate so org-billed tests exercise
// the actual decisions the handler depends on; only the write (deductCreditsWithOrgSupport) is
// stubbed. A hand-written stand-in for either would drift from the shared implementation.
const { runElevenLabsWithCapacity, generatorFactory } = vi.hoisted(() => ({
  runElevenLabsWithCapacity: vi.fn(),
  generatorFactory: vi.fn(),
}));
vi.mock('@bike4mind/services', async () => {
  const creditService = await vi.importActual<typeof import('@bike4mind/services/creditService')>(
    '@bike4mind/services/creditService'
  );
  const services = await vi.importActual<typeof import('@bike4mind/services')>('@bike4mind/services');
  return {
    organizationService: { isCurrentOrgMember: services.organizationService.isCurrentOrgMember },
    apiKeyService: { getEffectiveApiKeyWithSource: (...a: unknown[]) => getEffectiveApiKeyWithSource(...a) },
    creditService: {
      ...creditService,
      deductCreditsWithOrgSupport: (...a: unknown[]) => deductCredits(...a),
    },
    estimateMusicCredits: (...a: unknown[]) => estimateMusicCredits(...a),
    ProviderBusyError: services.ProviderBusyError,
    runElevenLabsWithCapacity: (...a: unknown[]) => runElevenLabsWithCapacity(...a),
  };
});
// The real module underneath: @bike4mind/services (imported for real above) reads its constants.
vi.mock('@bike4mind/utils', async importActual => ({
  ...(await importActual<typeof import('@bike4mind/utils')>()),
  aiMusicService: (...a: unknown[]) => generatorFactory(...a),
  getSettingsValue: (...a: unknown[]) => getSettingsValue(...a),
  getSettingsMap: (...a: unknown[]) => getSettingsMap(...a),
}));
vi.mock('@bike4mind/utils/settings', async importOriginal => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getSettingsMap: (...a: unknown[]) => getSettingsMap(...a),
  getSettingsValue: (...a: unknown[]) => getSettingsValue(...a),
}));
const { recordRequestFeatureUsed } = vi.hoisted(() => ({ recordRequestFeatureUsed: vi.fn() }));
vi.mock('@bike4mind/server-utils/analytics/featureUsed', () => ({ recordRequestFeatureUsed }));
vi.mock('@bike4mind/server-utils/utils/saveGeneratedAssetToFiles', () => ({
  saveGeneratedAssetToFiles: (...a: unknown[]) => saveGeneratedAssetToFiles(...a),
}));

const { upload, getSignedUrl } = vi.hoisted(() => ({ upload: vi.fn(), getSignedUrl: vi.fn() }));
// Only the oversized-audio offload touches storage; the delivery module itself is real.
vi.mock('@bike4mind/server-utils/utils/storage/index', () => ({
  getFilesStorage: () => ({ upload, getSignedUrl }),
}));

import { ProviderBusyError } from '@bike4mind/services';
import handler from '../music';

type Handler = (req: unknown, res: unknown) => Promise<void>;

const run = (
  body: unknown,
  apiKeyInfo?: unknown,
  userOrganizationId?: string,
  headers: Record<string, string> = {}
) => {
  const { req, res } = createMocks({ method: 'POST', body, headers });
  const logger = { error: vi.fn(), warn: vi.fn() };
  Object.assign(req, {
    user: { id: 'u1', organizationId: userOrganizationId ?? null },
    apiKeyInfo,
    logger,
  });
  return { res, logger, promise: (handler as Handler)(req, res) };
};

beforeEach(() => {
  pendingHolds.clear();
  [
    getEffectiveApiKeyWithSource,
    deductCredits,
    estimateMusicCredits,
    generate,
    getSettingsValue,
    getSettingsMap,
    findById,
    orgFindById,
    userIncrement,
    orgIncrement,
    recordUsage,
    saveGeneratedAssetToFiles,
    settlementDraw,
    recordRequestFeatureUsed,
  ].forEach(m => m.mockReset());
  settlementDraw.mockReturnValue(0.5);
  recordUsage.mockResolvedValue(undefined);
  // Default: persistence is a no-op that reports "not saved", so tests not
  // exercising the save path see no persisted-file headers.
  saveGeneratedAssetToFiles.mockResolvedValue({ saved: false, reason: 'error' });
  upload.mockReset().mockResolvedValue(undefined);
  getSignedUrl.mockReset().mockResolvedValue('https://s3/offload');
  getEffectiveApiKeyWithSource.mockResolvedValue({ key: 'eleven-key', source: 'platform' });
  // Pass-through capacity gate: the gate's own behaviour is covered in @bike4mind/services.
  runElevenLabsWithCapacity
    .mockReset()
    .mockImplementation((_args: unknown, attempt: (call: { timeoutMs: number }) => unknown) =>
      attempt({ timeoutMs: 45_000 })
    );
  getSettingsMap.mockResolvedValue({});
  generatorFactory.mockReset().mockImplementation(() => ({ generate: (...a: unknown[]) => generate(...a) }));
  generate.mockResolvedValue({ audio: Buffer.from('song'), contentType: 'audio/mpeg' });
  findById.mockResolvedValue({ id: 'u1', currentCredits: 1000 });
  // Default reservation results (post-decrement balance, non-negative == funded).
  userIncrement.mockResolvedValue({ currentCredits: 850 });
  orgIncrement.mockResolvedValue({ currentCredits: 9000 });
});

describe('POST /api/ai/music', () => {
  it('refuses an unlisted model before holding credits or calling the provider', async () => {
    const refusal = new ForbiddenError('paid plan required', { errorCode: 'model_requires_subscription' });
    const assertAdmission = vi.fn(async (_modelId: string) => {
      throw refusal;
    });
    vi.mocked(createModelAdmission).mockResolvedValueOnce({ assert: assertAdmission, admits: async () => false });
    const { promise, res } = run({ prompt: 'a song', modelId: 'music_v1' });
    await promise;
    expect(res._getStatusCode()).toBe(403);
    expect(createModelAdmission).toHaveBeenCalledWith(expect.objectContaining({ id: 'u1' }), undefined, false, {
      feature: 'music',
      viaApiKey: false,
      organizationId: undefined,
    });
    expect(assertAdmission).toHaveBeenCalledWith('music_v1', { orgModelBackend: null });
    expect(userIncrement).not.toHaveBeenCalled();
    expect(generate).not.toHaveBeenCalled();
  });

  it('counts a generated track as music generation for the request, and a failed one not at all', async () => {
    getSettingsValue.mockReturnValue(false);
    estimateMusicCredits.mockReturnValue({ requiredCredits: 150, usdCost: 0.075, billedSeconds: 30 });

    await run({ prompt: 'lofi beat', lengthMs: 30000 }).promise;
    expect(recordRequestFeatureUsed).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ user: expect.objectContaining({ id: 'u1' }) }),
      'music_generation'
    );

    recordRequestFeatureUsed.mockClear();
    generate.mockRejectedValue(new Error('provider down'));
    const failed = run({ prompt: 'lofi beat', lengthMs: 30000 });
    await failed.promise;
    expect(failed.res._getStatusCode()).toBe(502);
    expect(recordRequestFeatureUsed).not.toHaveBeenCalled();
  });

  it('passes skipCache for enforceCredits so an admin flip applies on the next request', async () => {
    getSettingsValue.mockReturnValue(true);
    estimateMusicCredits.mockReturnValue({ requiredCredits: 150, usdCost: 0.075, billedSeconds: 30 });

    const { promise } = run({ prompt: 'lofi beat', lengthMs: 30000 });
    await promise;

    expect(getSettingsMap).toHaveBeenCalledWith(expect.anything(), { names: ['enforceCredits'], skipCache: true });
  });

  it('reserves then settles the user charge on a successful generation (enforceCredits on)', async () => {
    getSettingsValue.mockReturnValue(true);
    estimateMusicCredits.mockReturnValue({ requiredCredits: 150, usdCost: 0.075, billedSeconds: 30 });

    const { res, promise } = run({ prompt: 'lofi beat', lengthMs: 30000 });
    await promise;

    expect(res._getStatusCode()).toBe(200);
    expect(res._getData().toString()).toBe('song');
    // The billed length is what's forced on the provider: the same lengthMs must
    // drive the cost estimate AND the generate call, or billed != generated.
    expect(estimateMusicCredits).toHaveBeenCalledWith('elevenlabs', { lengthMs: 30000 });
    expect(generate).toHaveBeenCalledWith('lofi beat', {
      lengthMs: 30000,
      forceInstrumental: undefined,
      modelId: 'music_v1',
      format: undefined,
    });
    // Reserved up front (single call: funded, no rollback), then settled.
    expect(userIncrement).toHaveBeenCalledTimes(1);
    expect(userIncrement).toHaveBeenCalledWith('u1', -150);
    expect(deductCredits).toHaveBeenCalledTimes(1);
    const [params, , options] = deductCredits.mock.calls[0];
    // No API key -> personal billing: user pool, no organization.
    expect(params).toMatchObject({
      type: 'music_generation_usage',
      credits: 150,
      source: 'api',
      organization: null,
      model: 'music_v1',
    });
    expect(params.user).toMatchObject({ id: 'u1' });
    // Balance already moved at reservation -> settlement only writes the ledger row.
    expect(options).toMatchObject({ skipBalanceUpdate: true });
    expect(recordUsage).toHaveBeenCalledWith(
      expect.objectContaining({
        feature: 'music_generation',
        provider: 'elevenlabs',
        model: 'music_v1',
        // Must match the ledger write's source or the two analytics surfaces disagree.
        source: 'api',
        keySource: 'platform',
        ownerId: 'u1',
        ownerType: CreditHolderType.User,
        creditsCharged: 150,
        costUsd: 0.075,
        units: 30,
        status: 'ok',
      })
    );
  });

  it.each([
    [0.25, 151, [['u1', -151]]],
    [
      0.75,
      150,
      [
        ['u1', -151],
        ['u1', 1],
      ],
    ],
  ])(
    'settles a cost of N + 0.5 credits as N or N+1 and refunds the round-up difference (draw %s -> %s)',
    async (draw, charged, balanceMoves) => {
      getSettingsValue.mockReturnValue(true);
      settlementDraw.mockReturnValue(draw);
      estimateMusicCredits.mockReturnValue({
        requiredCredits: 151,
        usdCost: 150.5 / CREDITS_PER_USD_COST,
        billedSeconds: 30,
      });

      const { res, promise } = run({ prompt: 'lofi beat', lengthMs: 30000 });
      await promise;

      expect(res._getStatusCode()).toBe(200);
      // Held on the round-up, then only the drawn amount is kept.
      expect(userIncrement.mock.calls).toEqual(balanceMoves);
      expect(deductCredits.mock.calls[0][0]).toMatchObject({ credits: charged });
      expect(recordUsage).toHaveBeenCalledWith(expect.objectContaining({ creditsCharged: charged }));
    }
  );

  it('settles a tiny cost at 0: whole hold refunded, no ledger row, usage event still recorded', async () => {
    getSettingsValue.mockReturnValue(true);
    settlementDraw.mockReturnValue(0.5);
    estimateMusicCredits.mockReturnValue({ requiredCredits: 1, usdCost: 0.00001, billedSeconds: 30 });

    const { res, promise } = run({ prompt: 'lofi beat', lengthMs: 30000 });
    await promise;

    expect(res._getStatusCode()).toBe(200);
    expect(userIncrement.mock.calls).toEqual([
      ['u1', -1],
      ['u1', 1],
    ]);
    expect(deductCredits).not.toHaveBeenCalled();
    expect(recordUsage).toHaveBeenCalledWith(
      expect.objectContaining({ feature: 'music_generation', status: 'ok', creditsCharged: 0, costUsd: 0.00001 })
    );
  });

  it('stamps source cli on the ledger row and usage event for the b4m CLI', async () => {
    getSettingsValue.mockReturnValue(true);
    estimateMusicCredits.mockReturnValue({ requiredCredits: 150, usdCost: 0.075, billedSeconds: 30 });

    const { res, promise } = run({ prompt: 'lofi beat', lengthMs: 30000 }, undefined, undefined, {
      'user-agent': 'b4m-cli/0.9.3',
    });
    await promise;

    expect(res._getStatusCode()).toBe(200);
    // Same classifier apiKeyAuth stamps on ApiKeyUsageLog, so the dashboard slices agree.
    expect(deductCredits.mock.calls[0][0]).toMatchObject({ source: 'cli' });
    expect(recordUsage).toHaveBeenCalledWith(expect.objectContaining({ source: 'cli', creditsCharged: 150 }));
  });

  it('forwards caller-supplied forceInstrumental and format to the provider and the saved copy metadata', async () => {
    getSettingsValue.mockReturnValue(false);
    estimateMusicCredits.mockReturnValue({ requiredCredits: 0, usdCost: 0, billedSeconds: 30 });
    // A saveable non-mpeg type, so the provider's content type can only reach the
    // save and the response by pass-through - a route that hardcoded audio/mpeg
    // anywhere on this path would fail here.
    generate.mockResolvedValue({ audio: Buffer.from('wav'), contentType: 'audio/wav' });
    saveGeneratedAssetToFiles.mockResolvedValue({
      saved: true,
      fileId: 'fab1',
      s3Key: 'k/audio.mp3',
      fileName: 'music-x.mp3',
    });

    const { res, promise } = run({
      prompt: 'instrumental study loop',
      lengthMs: 30000,
      forceInstrumental: true,
      format: 'mp3_44100_192',
    });
    await promise;

    expect(res._getStatusCode()).toBe(200);
    // Real values, not `undefined`: toHaveBeenCalledWith uses toEqual semantics, so
    // asserting `undefined` can't tell "forwarded" from "silently dropped". Dropping
    // either field here means a caller asking for an instrumental track in a given
    // format quietly gets vocals in the default one.
    expect(generate).toHaveBeenCalledWith('instrumental study loop', {
      lengthMs: 30000,
      forceInstrumental: true,
      modelId: 'music_v1',
      format: 'mp3_44100_192',
    });
    expect(saveGeneratedAssetToFiles).toHaveBeenCalledWith(
      expect.objectContaining({
        contentType: 'audio/wav',
        generation: expect.objectContaining({ generator: 'music' }),
      }),
      expect.anything()
    );
    expect(res.getHeader('Content-Type')).toBe('audio/wav');
    expect(res.getHeader('Content-Length')).toBe(3);
  });

  it('does NOT reserve or charge when enforceCredits is off, but still records analytics (COGS, 0 credits)', async () => {
    getSettingsValue.mockReturnValue(false);
    estimateMusicCredits.mockReturnValue({ requiredCredits: 150, usdCost: 0.075, billedSeconds: 30 });

    const { res, promise } = run({ prompt: 'ambient pad', lengthMs: 30000 });
    await promise;

    expect(res._getStatusCode()).toBe(200);
    expect(userIncrement).not.toHaveBeenCalled();
    expect(deductCredits).not.toHaveBeenCalled();
    // Analytics is decoupled from billing: the event still fires with the true
    // provider COGS and zero credits charged.
    expect(recordUsage).toHaveBeenCalledWith(
      expect.objectContaining({ feature: 'music_generation', creditsCharged: 0, costUsd: 0.075, status: 'ok' })
    );
  });

  it('records the billed length as units', async () => {
    getSettingsValue.mockReturnValue(true);
    // Length defaulted by the schema when omitted; the estimator bills that
    // length and units must follow the billed value.
    estimateMusicCredits.mockReturnValue({ requiredCredits: 50, usdCost: 0.025, billedSeconds: 10 });

    const { res, promise } = run({ prompt: 'background music' });
    await promise;

    expect(res._getStatusCode()).toBe(200);
    expect(recordUsage).toHaveBeenCalledWith(expect.objectContaining({ feature: 'music_generation', units: 10 }));
  });

  it("stamps keySource 'user' when the call ran on the user's own ElevenLabs key", async () => {
    getEffectiveApiKeyWithSource.mockResolvedValue({ key: 'own-key', source: 'user' });
    getSettingsValue.mockReturnValue(true);
    estimateMusicCredits.mockReturnValue({ requiredCredits: 150, usdCost: 0.075, billedSeconds: 30 });

    const { res, promise } = run({ prompt: 'jazz', lengthMs: 30000 });
    await promise;

    expect(res._getStatusCode()).toBe(200);
    expect(recordUsage).toHaveBeenCalledWith(expect.objectContaining({ keySource: 'user' }));
  });

  it('rejects (422) and rolls back the reservation before generating when the balance is short', async () => {
    getSettingsValue.mockReturnValue(true);
    estimateMusicCredits.mockReturnValue({ requiredCredits: 300, usdCost: 0.15, billedSeconds: 60 });
    // Reserve overdraws: route must roll back and reject.
    userIncrement.mockResolvedValue({ currentCredits: -40 });

    const { res, promise } = run({ prompt: 'epic orchestral', lengthMs: 60000 });
    await promise;

    expect(res._getStatusCode()).toBe(422);
    // Reserve (-300) then immediate rollback (+300); nothing generated or settled.
    expect(userIncrement).toHaveBeenCalledTimes(2);
    expect(userIncrement).toHaveBeenNthCalledWith(1, 'u1', -300);
    expect(userIncrement).toHaveBeenNthCalledWith(2, 'u1', 300);
    expect(generate).not.toHaveBeenCalled();
    expect(deductCredits).not.toHaveBeenCalled();
    expect(recordUsage).not.toHaveBeenCalled();
  });

  it('returns 503 (not 401) when no provider key resolves (no reservation)', async () => {
    getEffectiveApiKeyWithSource.mockResolvedValue(undefined);

    const { res, promise } = run({ prompt: 'jazz', lengthMs: 30000 });
    await promise;

    // A missing provider key is a capability gap, not an auth failure - a 401 would
    // wrongly tell an API-key caller to re-authenticate.
    expect(res._getStatusCode()).toBe(503);
    expect(res._getJSONData()).toMatchObject({ error: 'No elevenlabs API key configured' });
    expect(userIncrement).not.toHaveBeenCalled();
    expect(generate).not.toHaveBeenCalled();
    expect(deductCredits).not.toHaveBeenCalled();
  });

  it('forwards the persisted-file id, name, and signed URL as response headers', async () => {
    getSettingsValue.mockReturnValue(false);
    estimateMusicCredits.mockReturnValue({ requiredCredits: 0, usdCost: 0, billedSeconds: 30 });
    saveGeneratedAssetToFiles.mockResolvedValue({
      saved: true,
      fileId: 'fab1',
      s3Key: 'k/audio.mp3',
      fileName: 'music-lofi-beat.mp3',
      fileUrl: 'https://signed.example/music.mp3',
    });

    const { res, promise } = run({ prompt: 'lofi beat', lengthMs: 30000 });
    await promise;

    expect(res._getStatusCode()).toBe(200);
    // Saved as a 'music' generation (not a sound effect) with its provenance.
    expect(saveGeneratedAssetToFiles).toHaveBeenCalledWith(
      {
        userId: expect.any(String),
        bytes: expect.any(Buffer),
        contentType: expect.any(String),
        generation: {
          generator: 'music',
          provider: expect.any(String),
          modelId: expect.any(String),
          prompt: 'lofi beat',
          durationSeconds: 30,
          request: expect.objectContaining({ prompt: 'lofi beat', lengthMs: 30000 }),
        },
      },
      expect.anything()
    );
    // The signed URL must ride the header: the CLI cannot re-resolve one via
    // GET /api/files/:id until the async moderation scan flips the file to 'clean'.
    expect(res.getHeader('X-B4M-Audio-Saved')).toBe('true');
    expect(res.getHeader('X-B4M-Audio-Fab-File-Id')).toBe('fab1');
    expect(res.getHeader('X-B4M-Audio-File-Name')).toBe('music-lofi-beat.mp3');
    expect(res.getHeader('X-B4M-Audio-File-Url')).toBe('https://signed.example/music.mp3');
  });

  it('rejects an invalid body (422) without resolving a key', async () => {
    const { res, promise } = run({ prompt: '' });
    await promise;

    expect(res._getStatusCode()).toBe(422);
    expect(getEffectiveApiKeyWithSource).not.toHaveBeenCalled();
  });

  it('rejects an out-of-range length (422) without resolving a key', async () => {
    // Below the 3s ElevenLabs minimum.
    const { res, promise } = run({ prompt: 'blip', lengthMs: 500 });
    await promise;

    expect(res._getStatusCode()).toBe(422);
    expect(getEffectiveApiKeyWithSource).not.toHaveBeenCalled();
  });

  it.each(['alaw_8000', ''])('refuses format %j with 422, before reserving or generating', async format => {
    getSettingsValue.mockReturnValue(true);
    estimateMusicCredits.mockReturnValue({ requiredCredits: 150, usdCost: 0.075, billedSeconds: 30 });

    const { res, promise } = run({ prompt: 'thunder score', lengthMs: 30000, format });
    await promise;

    expect(res._getStatusCode()).toBe(422);
    expect(res._getJSONData().error).toContain(`'${format}'`);
    expect(userIncrement).not.toHaveBeenCalled();
    expect(generate).not.toHaveBeenCalled();
  });

  it('still answers 502 when refunding the failed generation also fails', async () => {
    getSettingsValue.mockReturnValue(true);
    estimateMusicCredits.mockReturnValue({ requiredCredits: 150, usdCost: 0.075, billedSeconds: 30 });
    generate.mockRejectedValue(new Error('provider down'));
    userIncrement.mockResolvedValueOnce({ currentCredits: 850 }).mockRejectedValueOnce(new Error('db down'));

    const { res, promise } = run({ prompt: 'thunder score', lengthMs: 30000 });
    await promise;

    expect(res._getStatusCode()).toBe(502);
    expect(userIncrement).toHaveBeenNthCalledWith(2, 'u1', 150);
    expect(recordUsage).toHaveBeenCalledWith(expect.objectContaining({ status: 'error' }));
  });

  it('answers an exhausted provider quota with 503 temporarily unavailable, at warn, and refunds', async () => {
    getSettingsValue.mockReturnValue(true);
    estimateMusicCredits.mockReturnValue({ requiredCredits: 150, usdCost: 0.075, billedSeconds: 30 });
    generate.mockRejectedValue(
      new ProviderQuotaExhaustedError('elevenlabs', 401, '{"detail":{"status":"quota_exceeded"}}', 'quota exhausted')
    );

    const { res, logger, promise } = run({ prompt: 'thunder score', lengthMs: 30000 });
    await promise;

    expect(res._getStatusCode()).toBe(503);
    expect(res._getJSONData()).toEqual({
      error: 'Music generation is temporarily unavailable. Please try again later.',
    });
    expect(logger.warn).toHaveBeenCalledWith(
      'Music generation unavailable: provider quota exhausted',
      expect.objectContaining({ status: 401 })
    );
    expect(logger.error).not.toHaveBeenCalled();
    expect(userIncrement).toHaveBeenNthCalledWith(2, 'u1', 150);
    expect(deductCredits).not.toHaveBeenCalled();
  });

  it('maps an upstream provider failure to 502 and refunds the reservation', async () => {
    getSettingsValue.mockReturnValue(true);
    estimateMusicCredits.mockReturnValue({ requiredCredits: 150, usdCost: 0.075, billedSeconds: 30 });
    generate.mockRejectedValue(new Error('ElevenLabs music generation failed: 429'));

    const { res, promise } = run({ prompt: 'thunder score', lengthMs: 30000 });
    await promise;

    expect(res._getStatusCode()).toBe(502);
    // Reserved (-150), then refunded (+150) because generation failed; never settled.
    expect(userIncrement).toHaveBeenCalledTimes(2);
    expect(userIncrement).toHaveBeenNthCalledWith(1, 'u1', -150);
    expect(userIncrement).toHaveBeenNthCalledWith(2, 'u1', 150);
    expect(deductCredits).not.toHaveBeenCalled();
    // A failed generation still logs an analytics event, as an error with no cost.
    expect(recordUsage).toHaveBeenCalledWith(
      expect.objectContaining({ feature: 'music_generation', status: 'error', creditsCharged: 0, costUsd: 0 })
    );
  });

  it('runs the generation through the shared ElevenLabs capacity gate', async () => {
    getSettingsValue.mockReturnValue(true);
    estimateMusicCredits.mockReturnValue({ requiredCredits: 150, usdCost: 0.075, billedSeconds: 30 });

    const { res, promise } = run({ prompt: 'thunder score', lengthMs: 30000 });
    await promise;

    expect(res._getStatusCode()).toBe(200);
    expect(runElevenLabsWithCapacity).toHaveBeenCalledWith(
      expect.objectContaining({ operation: 'music', apiKey: 'eleven-key' }),
      expect.any(Function)
    );
    const [capacityArgs] = runElevenLabsWithCapacity.mock.calls[0] as [
      { db: { adminSettings: unknown; caches: unknown } },
    ];
    expect(capacityArgs.db.adminSettings).toBe(adminSettingsRepository);
    expect(capacityArgs.db.caches).toBe(cacheRepository);
  });

  it('forwards the capacity-granted timeout into the music generator factory', async () => {
    getSettingsValue.mockReturnValue(true);
    estimateMusicCredits.mockReturnValue({ requiredCredits: 150, usdCost: 0.075, billedSeconds: 30 });
    runElevenLabsWithCapacity.mockImplementation((_args: unknown, attempt: (call: { timeoutMs: number }) => unknown) =>
      attempt({ timeoutMs: 12_345 })
    );

    const { res, promise } = run({ prompt: 'thunder score', lengthMs: 30000 });
    await promise;

    expect(res._getStatusCode()).toBe(200);
    expect(generatorFactory).toHaveBeenCalledWith('elevenlabs', 'eleven-key', expect.anything(), { timeoutMs: 12_345 });
  });

  it('maps a provider at capacity to 429, refunds, and records no usage when no call was made', async () => {
    getSettingsValue.mockReturnValue(true);
    estimateMusicCredits.mockReturnValue({ requiredCredits: 150, usdCost: 0.075, billedSeconds: 30 });
    runElevenLabsWithCapacity.mockRejectedValue(new ProviderBusyError('elevenlabs', 'slots_exhausted', 5));

    const { res, promise } = run({ prompt: 'thunder score', lengthMs: 30000 });
    await promise;

    expect(res._getStatusCode()).toBe(429);
    expect(generate).not.toHaveBeenCalled();
    expect(userIncrement).toHaveBeenNthCalledWith(1, 'u1', -150);
    expect(userIncrement).toHaveBeenNthCalledWith(2, 'u1', 150);
    expect(deductCredits).not.toHaveBeenCalled();
    expect(recordUsage).not.toHaveBeenCalled();
  });

  it('records an error usage event when the provider kept answering 429', async () => {
    getSettingsValue.mockReturnValue(true);
    estimateMusicCredits.mockReturnValue({ requiredCredits: 150, usdCost: 0.075, billedSeconds: 30 });
    runElevenLabsWithCapacity.mockRejectedValue(new ProviderBusyError('elevenlabs', 'upstream_rate_limited', 2));

    const { res, promise } = run({ prompt: 'thunder score', lengthMs: 30000 });
    await promise;

    expect(res._getStatusCode()).toBe(429);
    expect(userIncrement).toHaveBeenNthCalledWith(2, 'u1', 150);
    expect(recordUsage).toHaveBeenCalledWith(
      expect.objectContaining({ feature: 'music_generation', status: 'error', creditsCharged: 0, costUsd: 0 })
    );
  });

  it('refunds the ORG pool (not the user) when an org-billed generation fails', async () => {
    getSettingsValue.mockReturnValue(true);
    estimateMusicCredits.mockReturnValue({ requiredCredits: 200, usdCost: 0.1, billedSeconds: 40 });
    findById.mockResolvedValue({ id: 'u1', currentCredits: 0 });
    orgFindById.mockResolvedValue({ id: 'org1', currentCredits: 10000, userDetails: [], users: [{ userId: 'u1' }] });
    generate.mockRejectedValue(new Error('ElevenLabs music generation failed: 500'));

    const { res, promise } = run(
      { prompt: 'orchestral', lengthMs: 40000 },
      { billingOwnerType: CreditHolderType.Organization, organizationId: 'org1' }
    );
    await promise;

    expect(res._getStatusCode()).toBe(502);
    // The refund must go back to whoever was reserved against - the org, via
    // holderMethods - not the user pool.
    expect(orgIncrement).toHaveBeenNthCalledWith(1, 'org1', -200);
    expect(orgIncrement).toHaveBeenNthCalledWith(2, 'org1', 200);
    expect(userIncrement).not.toHaveBeenCalled();
    expect(deductCredits).not.toHaveBeenCalled();
  });

  it('returns the audio and keeps the hold refundable when the settlement ledger write fails', async () => {
    getSettingsValue.mockReturnValue(true);
    estimateMusicCredits.mockReturnValue({ requiredCredits: 150, usdCost: 0.075, billedSeconds: 30 });
    // A failed settlement must preserve the provider output and leave its hold refundable.
    deductCredits.mockRejectedValue(new Error('mongo down'));

    const { res, promise } = run({ prompt: 'lofi beat', lengthMs: 30000 });
    await promise;

    expect(res._getStatusCode()).toBe(200);
    expect(res._getData().toString()).toBe('song');
    // The transaction rolled back: the sweep can refund the unresolved reservation.
    expect(userIncrement).toHaveBeenCalledTimes(1);
    expect(pendingHolds.has('hold-1')).toBe(true);
    expect(pendingHolds.get('hold-1')).not.toHaveProperty('settledCredits');
    expect(recordUsage).toHaveBeenCalledWith(
      expect.objectContaining({ feature: 'music_generation', status: 'ok', creditsCharged: 0 })
    );
  });

  const orgKey = { billingOwnerType: CreditHolderType.Organization, organizationId: 'org1' };

  it('reserves and settles against the org pool for an org-billed API key (user stays the actor)', async () => {
    getSettingsValue.mockReturnValue(true);
    estimateMusicCredits.mockReturnValue({ requiredCredits: 200, usdCost: 0.1, billedSeconds: 40 });
    // Personal pool is empty on purpose: an org-billed key must draw from the org.
    findById.mockResolvedValue({ id: 'u1', currentCredits: 0 });
    orgFindById.mockResolvedValue({ id: 'org1', currentCredits: 10000, userDetails: [], users: [{ userId: 'u1' }] });

    const { res, promise } = run({ prompt: 'orchestral', lengthMs: 40000 }, orgKey);
    await promise;

    expect(res._getStatusCode()).toBe(200);
    // Reserved against the org, not the user.
    expect(orgIncrement).toHaveBeenCalledWith('org1', -200);
    expect(userIncrement).not.toHaveBeenCalled();
    expect(deductCredits).toHaveBeenCalledTimes(1);
    const [params] = deductCredits.mock.calls[0];
    expect(params).toMatchObject({ type: 'music_generation_usage', credits: 200 });
    expect(params.organization).toMatchObject({ id: 'org1' });
    expect(params.user).toMatchObject({ id: 'u1' });
    expect(recordUsage).toHaveBeenCalledWith(
      expect.objectContaining({
        ownerId: 'org1',
        ownerType: CreditHolderType.Organization,
        userId: 'u1',
        creditsCharged: 200,
      })
    );
  });

  it('bills the org seat of a browser/JWT member (organizationId from the user)', async () => {
    getSettingsValue.mockReturnValue(true);
    estimateMusicCredits.mockReturnValue({ requiredCredits: 100, usdCost: 0.05, billedSeconds: 20 });
    orgFindById.mockResolvedValue({ id: 'orgSeat', currentCredits: 5000, userDetails: [], users: [{ userId: 'u1' }] });

    // No API key: JWT session whose user belongs to an org.
    const { res, promise } = run({ prompt: 'chime melody', lengthMs: 20000 }, undefined, 'orgSeat');
    await promise;

    expect(res._getStatusCode()).toBe(200);
    expect(orgFindById).toHaveBeenCalledWith('orgSeat');
    expect(orgIncrement).toHaveBeenCalledWith('orgSeat', -100);
    expect(userIncrement).not.toHaveBeenCalled();
    expect(recordUsage).toHaveBeenCalledWith(
      expect.objectContaining({ ownerId: 'orgSeat', ownerType: CreditHolderType.Organization, userId: 'u1' })
    );
  });

  it('rejects (422) before reserving when the org per-member cap is reached', async () => {
    getSettingsValue.mockReturnValue(true);
    estimateMusicCredits.mockReturnValue({ requiredCredits: 300, usdCost: 0.15, billedSeconds: 60 });
    // Pool is flush, but the member's usage + this request exceeds maxCreditsPerMember (100 + 300 > 200).
    orgFindById.mockResolvedValue({
      id: 'org1',
      currentCredits: 100000,
      maxCreditsPerMember: 200,
      userDetails: [{ id: 'u1', usedCredits: 100 }],
      users: [{ userId: 'u1' }],
    });

    const { res, promise } = run({ prompt: 'anthem', lengthMs: 60000 }, orgKey);
    await promise;

    expect(res._getStatusCode()).toBe(422);
    // Cap is enforced before touching the pool.
    expect(orgIncrement).not.toHaveBeenCalled();
    expect(generate).not.toHaveBeenCalled();
    expect(deductCredits).not.toHaveBeenCalled();
  });

  // An org-billed key's target is stamped at mint time and never revisited, so a key whose holder
  // has since left the org used to keep drawing on that org's pool. The refusal must land BEFORE
  // the pool is touched.
  it('refuses an org-billed API key whose holder is no longer on the org roster', async () => {
    getSettingsValue.mockReturnValue(true);
    estimateMusicCredits.mockReturnValue({ requiredCredits: 200, usdCost: 0.1, billedSeconds: 40 });
    findById.mockResolvedValue({ id: 'u1', currentCredits: 0 });
    orgFindById.mockResolvedValue({ id: 'org1', currentCredits: 10000, userDetails: [], users: [] });

    const { res, promise } = run({ prompt: 'orchestral', lengthMs: 40000 }, orgKey);
    await promise;

    expect(res._getStatusCode()).toBe(400);
    expect(JSON.stringify(res._getJSONData())).toContain('Re-mint');
    expect(orgIncrement).not.toHaveBeenCalled();
    expect(generate).not.toHaveBeenCalled();
  });

  // A platform admin is authorized to mint an org-billed key for a customer org but is never on
  // that org's roster, so a roster-only gate would break the key on its first call.
  it('admits a platform admin holding an org-billed key for an org they are not on', async () => {
    getSettingsValue.mockReturnValue(true);
    estimateMusicCredits.mockReturnValue({ requiredCredits: 200, usdCost: 0.1, billedSeconds: 40 });
    findById.mockResolvedValue({ id: 'u1', currentCredits: 0, isAdmin: true });
    orgFindById.mockResolvedValue({ id: 'org1', currentCredits: 10000, userDetails: [], users: [] });

    const { res, promise } = run({ prompt: 'orchestral', lengthMs: 40000 }, orgKey);
    await promise;

    expect(res._getStatusCode()).toBe(200);
    expect(orgIncrement).toHaveBeenCalled();
  });

  // The other side of that gate, deliberately: a browser/JWT caller did not ask for org billing,
  // so a stale own-org pointer degrades as before rather than locking them out of the route.
  it('does not apply the roster check to a browser/JWT caller billing their own org seat', async () => {
    getSettingsValue.mockReturnValue(true);
    estimateMusicCredits.mockReturnValue({ requiredCredits: 200, usdCost: 0.1, billedSeconds: 40 });
    findById.mockResolvedValue({ id: 'u1', currentCredits: 0 });
    orgFindById.mockResolvedValue({ id: 'orgSeat', currentCredits: 10000, userDetails: [], users: [] });

    const { res, promise } = run({ prompt: 'orchestral', lengthMs: 40000 }, undefined, 'orgSeat');
    await promise;

    expect(res._getStatusCode()).toBe(200);
    expect(orgIncrement).toHaveBeenCalled();
  });

  it('bills the user pool for a user-billed API key (billingOwnerType User), ignoring the org seat', async () => {
    getSettingsValue.mockReturnValue(true);
    estimateMusicCredits.mockReturnValue({ requiredCredits: 150, usdCost: 0.075, billedSeconds: 30 });

    // User-billed key even though the user has an org seat: bill the user.
    const { res, promise } = run(
      { prompt: 'rainy jazz', lengthMs: 30000 },
      { billingOwnerType: CreditHolderType.User },
      'orgSeat'
    );
    await promise;

    expect(res._getStatusCode()).toBe(200);
    expect(orgFindById).not.toHaveBeenCalled();
    expect(orgIncrement).not.toHaveBeenCalled();
    expect(userIncrement).toHaveBeenCalledWith('u1', -150);
    const [params] = deductCredits.mock.calls[0];
    expect(params.organization).toBeNull();
    expect(recordUsage).toHaveBeenCalledWith(
      expect.objectContaining({ ownerId: 'u1', ownerType: CreditHolderType.User })
    );
  });

  describe('generated-audio delivery', () => {
    const savedCopy = {
      saved: true,
      fileId: 'fab1',
      s3Key: 'k/audio.mp3',
      fileName: 'audio-1.mp3',
      fileUrl: 'https://signed.example/audio.mp3',
    };
    const oversized = () => Buffer.alloc(4 * 1024 * 1024 + 1);

    beforeEach(() => {
      getSettingsValue.mockReturnValue(false);
      estimateMusicCredits.mockReturnValue({ requiredCredits: 0, usdCost: 0, billedSeconds: 30 });
    });

    it('returns base64 JSON with the audio and save fields for encoding: base64', async () => {
      saveGeneratedAssetToFiles.mockResolvedValue(savedCopy);
      const { res, promise } = run({ prompt: 'lofi beat', lengthMs: 30000, encoding: 'base64' });
      await promise;
      expect(res._getStatusCode()).toBe(200);
      expect(res._getJSONData()).toEqual({
        delivery: 'inline',
        audio: Buffer.from('song').toString('base64'),
        contentType: 'audio/mpeg',
        saved: true,
        fabFileId: savedCopy.fileId,
        fileName: savedCopy.fileName,
        fileUrl: savedCopy.fileUrl,
      });
    });

    it('skips persistence for a throwaway preview', async () => {
      const { res, promise } = run({ prompt: 'lofi beat', lengthMs: 30000, preview: true });
      await promise;
      expect(res._getStatusCode()).toBe(200);
      expect(saveGeneratedAssetToFiles).not.toHaveBeenCalled();
      expect(res.getHeader('X-B4M-Audio-Saved')).toBeUndefined();
    });

    it('reports saveSkippedReason in the base64 body when the save was skipped', async () => {
      saveGeneratedAssetToFiles.mockResolvedValue({ saved: false, reason: 'storage_limit' });
      const { res, promise } = run({ prompt: 'lofi beat', lengthMs: 30000, encoding: 'base64' });
      await promise;
      expect(res._getJSONData()).toMatchObject({ saved: false, saveSkippedReason: 'storage_limit' });
    });

    it('serves an oversized base64 result by the saved copy URL without offloading', async () => {
      const audio = oversized();
      generate.mockResolvedValue({ audio, contentType: 'audio/mpeg' });
      saveGeneratedAssetToFiles.mockResolvedValue(savedCopy);
      const { res, promise } = run({ prompt: 'lofi beat', lengthMs: 30000, encoding: 'base64' });
      await promise;
      expect(res._getStatusCode()).toBe(200);
      expect(res._getJSONData()).toMatchObject({
        delivery: 'url',
        url: savedCopy.fileUrl,
        bytes: audio.length,
        saved: true,
      });
      expect(upload).not.toHaveBeenCalled();
    });

    it('redirects an unsaved oversized binary result with a 303 to an offloaded URL', async () => {
      generate.mockResolvedValue({ audio: oversized(), contentType: 'audio/mpeg' });
      const { res, promise } = run({ prompt: 'lofi beat', lengthMs: 30000, preview: true });
      await promise;
      expect(res._getStatusCode()).toBe(303);
      expect(res._getRedirectUrl()).toBe('https://s3/offload');
      expect(upload).toHaveBeenCalledTimes(1);
    });
  });
});
