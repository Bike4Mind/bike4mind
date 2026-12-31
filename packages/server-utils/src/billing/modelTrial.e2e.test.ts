import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { IUserDocument } from '@bike4mind/common';
import { AdminSettings, mongoose } from '@bike4mind/database';
import { ModelTrialUseModel, modelTrialUseRepository } from '@bike4mind/database/models/billing/ModelTrialUseModel';
import { createMongoServer, MONGO_TEST_TIMEOUT_MS } from '../../../../packages/database/src/__test__/createMongoServer';

vi.setConfig({ testTimeout: MONGO_TEST_TIMEOUT_MS, hookTimeout: MONGO_TEST_TIMEOUT_MS });

// The tier, catalog and admission have their own suites; the settings, count and budget here are real.
vi.mock('./freeTierDailyCapGate', () => ({ isFreeTierCapUser: async () => true }));
vi.mock('./cheapLane', () => ({
  // 8,000 output tokens cost $0.30, the smallest hold a try takes.
  loadPlatformCatalog: async () => [
    {
      id: 'better',
      name: 'Better',
      type: 'text',
      max_tokens: 64_000,
      pricing: { 200_000: { input: 5 / 1e6, output: 37.5 / 1e6 } },
    },
  ],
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
  // admitModelTrial imports modelAdmission on demand, and overlapping imports of a mocked module can get the real
  // one. So admits run one at a time here, and the count and the budget are what run in parallel.
  it('takes exactly the allowance under parallel claims, then refuses a try and hides the offer', async () => {
    const claims = await Promise.all(Array.from({ length: 20 }, () => modelTrialUseRepository.claim('u1', 3)));
    expect(claims.filter(Boolean)).toHaveLength(3);
    expect(await modelTrialUseRepository.used('u1')).toBe(3);
    await expect(admit('u1')).rejects.toMatchObject({ statusCode: 403 });
    await expect(getModelTrialOffer({ user: user('u1'), viaApiKey: false, logger })).resolves.toBeNull();
  });

  it('counts each granted try against the allowance', async () => {
    for (let i = 0; i < 3; i++) await admit('u2');
    await expect(admit('u2')).rejects.toMatchObject({ statusCode: 403 });
    expect(await modelTrialUseRepository.used('u2')).toBe(3);
  });

  it('holds no more than the daily budget across parallel tries of different accounts', async () => {
    const grants: Awaited<ReturnType<typeof admit>>[] = [];
    for (let i = 0; i < 10; i++) grants.push(await admit(`b${i}`));
    const holds = await Promise.all(
      grants.map(g => g.processOptions.cheapLane.budget!.reserve({ preferredUsd: 0.3, minimumUsd: 0.3 }))
    );
    expect(holds.filter(h => !h.refused)).toHaveLength(3);
    await Promise.all(holds.map(h => (h.refused ? undefined : h.release())));
    await expect(getModelTrialOffer({ user: user('b0'), viaApiKey: false, logger })).resolves.toMatchObject({
      remaining: 2,
    });
  });

  it('hides the offer and takes no try when what is left of the budget cannot pay for one', async () => {
    const budget = (await admit('c1')).processOptions.cheapLane.budget!;
    const hold = await budget.reserve({ preferredUsd: 0.8, minimumUsd: 0.8 });
    if (hold.refused) throw new Error('expected a hold');
    await expect(getModelTrialOffer({ user: user('c2'), viaApiKey: false, logger })).resolves.toBeNull();
    await expect(admit('c2')).rejects.toMatchObject({ statusCode: 403 });
    expect(await modelTrialUseRepository.used('c2')).toBe(0);
    await hold.release();
  });
});
