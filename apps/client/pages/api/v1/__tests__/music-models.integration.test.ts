// @vitest-environment node
vi.mock('@bike4mind/server-utils/billing/assertMediaModelAdmission', () => ({
  filterAdmittedMediaModels: vi.fn(async (_user: unknown, models: unknown[]) => models),
}));

/**
 * Integration test for GET /api/v1/music-models through the real next-connect chain
 * (nextRouteForContract -> apiKeyAuth -> scope check -> validation -> handler). The model listing and the repository are mocked: their behaviour is covered elsewhere.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiKeyScope, ForbiddenError } from '@bike4mind/common';
import { fire, h, resetHarness, validateWithScopes } from '@server/generations/__test__/routeHarness';

vi.mock('@bike4mind/server-utils/utils/apiKeyTrust', () => ({
  resolveUntrustedKeyLimits: async (_owner: unknown, key: { rateLimit: unknown }) => ({
    rateLimit: key.rateLimit,
    ownerUntrusted: false,
  }),
}));
vi.mock('@bike4mind/server-utils/utils/apiKeyRateLimitCheck', async orig =>
  (await import('@server/generations/__test__/routeHarness')).apiKeyRateLimitCheckMock(orig)
);
vi.mock('@bike4mind/server-utils/middlewares/rateLimit', async () =>
  (await import('@server/generations/__test__/routeHarness')).rateLimitMiddlewareMock()
);
vi.mock('@bike4mind/server-utils/utils/userRateTier', async () =>
  (await import('@server/generations/__test__/routeHarness')).userRateTierMock()
);
vi.mock('@bike4mind/server-utils/utils/orgAccess', async orig =>
  (await import('@server/generations/__test__/routeHarness')).orgAccessMock(orig)
);
vi.mock('@bike4mind/server-utils/utils/analyticsLog', () => ({ logEvent: vi.fn().mockResolvedValue(undefined) }));
vi.mock('@bike4mind/services/userApiKeyService/validate', async orig =>
  (await import('@server/generations/__test__/routeHarness')).validateApiKeyMock(orig)
);
vi.mock('@bike4mind/database', async orig =>
  (await import('@server/generations/__test__/routeHarness')).databaseMock(orig)
);
vi.mock('@bike4mind/database/connect', async () =>
  (await import('@server/generations/__test__/routeHarness')).connectMock()
);
vi.mock('@bike4mind/database/models/auth/UserModel', async orig =>
  (await import('@server/generations/__test__/routeHarness')).userModelMock(orig)
);
vi.mock('@bike4mind/server-utils/generationJobs/wiring', async () =>
  (await import('@server/generations/__test__/routeHarness')).wiringMock()
);
vi.mock('@bike4mind/server-utils/generations/signOutputUrl', async () =>
  (await import('@server/generations/__test__/routeHarness')).signOutputUrlMock()
);
vi.mock('@bike4mind/server-utils/musicGenerations/listUsableMusicModels', async orig =>
  (await import('@server/generations/__test__/routeHarness')).listUsableMusicModelsMock(orig)
);
vi.mock('@server/auth/auth', async orig => (await import('@server/generations/__test__/routeHarness')).authMock(orig));

import { filterAdmittedMediaModels } from '@bike4mind/server-utils/billing/assertMediaModelAdmission';
import handler from '../music-models';

describe('GET /api/v1/music-models', () => {
  beforeEach(resetHarness);

  it('returns the usable models for the caller', async () => {
    validateWithScopes([ApiKeyScope.AI_GENERATE]);
    h.listUsableMusicModels.mockResolvedValue([{ id: 'lyria-3.5' }]);
    const { req, res } = fire({ url: '/api/v1/music-models' });
    await handler(req, res);
    expect(res._getStatusCode()).toBe(200);
    expect(res._getJSONData()).toEqual({ models: [{ id: 'lyria-3.5' }] });
    expect(h.listUsableMusicModels).toHaveBeenCalledWith('user-1', expect.anything());
    expect(filterAdmittedMediaModels).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'user-1' }),
      expect.any(Array),
      null,
      { feature: 'music', viaApiKey: true }
    );
  });

  it('403s a key without ai:generate', async () => {
    validateWithScopes([ApiKeyScope.READ_FILES]);
    const { req, res } = fire({ url: '/api/v1/music-models' });
    await handler(req, res);
    expect(res._getStatusCode()).toBe(403);
    expect(h.listUsableMusicModels).not.toHaveBeenCalled();
  });

  it('still lists models when the account selected in the web client can no longer be used', async () => {
    h.resolveBillingOrgId.mockImplementation(async (_req: unknown, requested?: string) => {
      if (requested) throw new ForbiddenError('You are not a member of the selected organization.');
      return null;
    });
    h.listUsableMusicModels.mockResolvedValue([]);
    const { req, res } = fire({
      url: '/api/v1/music-models',
      headers: { 'x-billing-account': 'd'.repeat(24) },
      apiKey: null,
    });
    await handler(req, res);
    expect(res._getStatusCode()).toBe(200);
    expect(h.resolveBillingOrgId).toHaveBeenCalledWith(expect.anything(), 'd'.repeat(24));
  });
});
