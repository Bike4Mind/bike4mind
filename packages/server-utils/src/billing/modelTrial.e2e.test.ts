import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { IUserDocument } from '@bike4mind/common';
import { AdminSettings, mongoose } from '@bike4mind/database';
import { ModelTrialUseModel, modelTrialUseRepository } from '@bike4mind/database/models/billing/ModelTrialUseModel';
import { createMongoServer, MONGO_TEST_TIMEOUT_MS } from '../../../../packages/database/src/__test__/createMongoServer';

vi.setConfig({ testTimeout: MONGO_TEST_TIMEOUT_MS, hookTimeout: MONGO_TEST_TIMEOUT_MS });

// The tier, catalog and admission have their own suites; the settings, count and budget here are real.
vi.mock('./freeTierDailyCapGate', () => ({ isFreeTierCapUser: async () => true }));
vi.mock('./cheapLane', () => ({
  loadPlatformCatalog: async () => [{ id: 'better', name: 'Better', type: 'text' }],
  refusePlatformPaidToolSpend: () => async () => undefined,
}));
vi.mock('./modelAdmission', () => ({
  createModelAdmission: async (_u: unknown, _m: unknown, _s: unknown, opts: { grantedModelId?: string }) => ({
    admits: async () => Boolean(opts.grantedModelId),
  }),
}));

import { admitModelTrial, getModelTrialOffer } from './modelTrial';

let server: Awaited<ReturnType<typeof createMongoServer>>;
const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() } as unknown as Parameters<
  typeof admitModelTrial
>[0]['logger'];
const user = (id: string) => ({ id, isAdmin: false, emailVerified: true, tags: [] }) as unknown as IUserDocument;
const admit = (id: string) =>
  admitModelTrial({ user: user(id), viaApiKey: false, requestedModel: 'better', billingOrganizationId: null, logger });

beforeAll(async () => {
  server = await createMongoServer();
  await mongoose.connect(server.getUri());
  await AdminSettings.insertMany([
    { settingName: 'enforceCredits', settingValue: true },
    { settingName: 'modelTrialTriesPerAccount', settingValue: 3 },
    { settingName: 'modelTrialModelId', settingValue: 'better' },
    { settingName: 'modelTrialDailyBudgetUsd', settingValue: 1 },
  ]);
});
afterAll(async () => {
  await mongoose.disconnect();
  await server?.stop();
});
beforeEach(async () => {
  await ModelTrialUseModel.deleteMany({});
});

describe('model trial against a real database', () => {
  it('grants exactly the allowance to parallel requests, then hides the offer', async () => {
    const results = await Promise.allSettled(Array.from({ length: 20 }, () => admit('u1')));
    expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(3);
    expect(await modelTrialUseRepository.used('u1')).toBe(3);
    await expect(getModelTrialOffer({ user: user('u1'), viaApiKey: false, logger })).resolves.toBeNull();
  });

  it('holds no more than the daily budget across parallel tries of different accounts', async () => {
    const grants = await Promise.all(Array.from({ length: 10 }, (_, i) => admit(`b${i}`)));
    const holds = await Promise.all(
      grants.map(g => g.processOptions.cheapLane.budget!.reserve({ preferredUsd: 0.3, minimumUsd: 0.3 }))
    );
    expect(holds.filter(h => !h.refused)).toHaveLength(3);
    await Promise.all(holds.map(h => (h.refused ? undefined : h.release())));
    await expect(getModelTrialOffer({ user: user('b0'), viaApiKey: false, logger })).resolves.toMatchObject({
      remaining: 2,
    });
  });
});
