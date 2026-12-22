import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import mongoose from 'mongoose';
import { createMongoServer, MONGO_TEST_TIMEOUT_MS } from '../../__test__/createMongoServer';
import { GearPromotionEarning, gearPromotionEarningRepository } from './GearPromotionEarningModel';

vi.setConfig({ testTimeout: MONGO_TEST_TIMEOUT_MS, hookTimeout: MONGO_TEST_TIMEOUT_MS });
let server: Awaited<ReturnType<typeof createMongoServer>>;

beforeAll(async () => {
  server = await createMongoServer();
  await mongoose.connect(server.getUri(), { autoIndex: false });
});

beforeEach(async () => {
  await GearPromotionEarning.deleteMany({});
});

afterAll(async () => {
  await mongoose.disconnect();
  await server?.stop();
});

const campaign = { channel: 'email', id: 'job-1' } as const;
const otherCampaign = { channel: 'email', id: 'job-2' } as const;

describe('gearPromotionEarningRepository.release', () => {
  it('frees room under the per-person ceiling, touching only that person and campaign', async () => {
    await gearPromotionEarningRepository.reserve(campaign, 'u1', 500, 500);
    await gearPromotionEarningRepository.reserve(campaign, 'u2', 500, 500);
    await gearPromotionEarningRepository.reserve(otherCampaign, 'u1', 500, 500);
    expect(await gearPromotionEarningRepository.reserve(campaign, 'u1', 500, 500)).toBe(false);

    expect(await gearPromotionEarningRepository.release(campaign, 'u1', 500)).toBe(true);

    expect(await gearPromotionEarningRepository.creditsEarned(campaign, 'u1')).toBe(0);
    expect(await gearPromotionEarningRepository.creditsEarned(campaign, 'u2')).toBe(500);
    expect(await gearPromotionEarningRepository.creditsEarned(otherCampaign, 'u1')).toBe(500);
    expect(await gearPromotionEarningRepository.reserve(campaign, 'u1', 500, 500)).toBe(true);
  });

  it('keeps what other claims earned and floors at 0', async () => {
    await gearPromotionEarningRepository.reserve(campaign, 'u1', 700, null);
    await gearPromotionEarningRepository.release(campaign, 'u1', 500);
    expect(await gearPromotionEarningRepository.creditsEarned(campaign, 'u1')).toBe(200);
    await gearPromotionEarningRepository.release(campaign, 'u1', 500);
    expect(await gearPromotionEarningRepository.creditsEarned(campaign, 'u1')).toBe(0);
  });

  it('creates no row for a person who has none', async () => {
    expect(await gearPromotionEarningRepository.release(campaign, 'u1', 500)).toBe(false);
    expect(await GearPromotionEarning.countDocuments({})).toBe(0);
  });
});
