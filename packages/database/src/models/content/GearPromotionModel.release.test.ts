import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import mongoose from 'mongoose';
import { createMongoServer, MONGO_TEST_TIMEOUT_MS } from '../../__test__/createMongoServer';
import { GearPromotion, gearPromotionRepository, type GearPromotionStatus } from './GearPromotionModel';

vi.setConfig({ testTimeout: MONGO_TEST_TIMEOUT_MS, hookTimeout: MONGO_TEST_TIMEOUT_MS });
let server: Awaited<ReturnType<typeof createMongoServer>>;

beforeAll(async () => {
  server = await createMongoServer();
  await mongoose.connect(server.getUri(), { autoIndex: false });
});

beforeEach(async () => {
  await GearPromotion.deleteMany({});
});

afterAll(async () => {
  await mongoose.disconnect();
  await server?.stop();
});

const DAY_MS = 24 * 60 * 60 * 1000;

const createPromotion = async (
  granted: { credits: number; claims: number },
  { status = 'active', endsAt = new Date(Date.now() + DAY_MS) }: { status?: GearPromotionStatus; endsAt?: Date } = {}
) => {
  const row = await GearPromotion.create({
    key: 'voice-dec',
    campaignRef: { channel: 'email', id: 'job-1' },
    trigger: { kind: 'action', action: 'b4m.voice.call_completed', params: {} },
    reward: { kind: 'credits', amount: 500 },
    pool: { maxCredits: 1_000, maxClaims: 2 },
    granted,
    startsAt: new Date(endsAt.getTime() - 7 * DAY_MS),
    endsAt,
    status,
  });
  return String(row._id);
};

const grantedOf = async (id: string) => (await GearPromotion.findById(id).lean())?.granted;

describe('gearPromotionRepository.release', () => {
  it('gives back one claim, so a full pool can be reserved again', async () => {
    const id = await createPromotion({ credits: 1_000, claims: 2 });
    expect(await gearPromotionRepository.reserve(id, 500)).toBe(false);

    expect(await gearPromotionRepository.release(id, 500)).toBe(true);
    expect(await grantedOf(id)).toEqual({ credits: 500, claims: 1 });

    expect(await gearPromotionRepository.reserve(id, 500)).toBe(true);
    expect(await grantedOf(id)).toEqual({ credits: 1_000, claims: 2 });
  });

  it.each(['paused', 'ended'] as const)(
    'lowers the totals of a promotion that is %s and past claim-by',
    async status => {
      const id = await createPromotion(
        { credits: 500, claims: 1 },
        { status, endsAt: new Date(Date.now() - 60 * DAY_MS) }
      );
      expect(await gearPromotionRepository.release(id, 500)).toBe(true);
      expect(await grantedOf(id)).toEqual({ credits: 0, claims: 0 });
    }
  );

  it('floors each counter at 0 on its own', async () => {
    const id = await createPromotion({ credits: 200, claims: 3 });
    await gearPromotionRepository.release(id, 500);
    expect(await grantedOf(id)).toEqual({ credits: 0, claims: 2 });

    await GearPromotion.collection.updateOne({ key: 'voice-dec' }, { $set: { granted: { credits: 900, claims: 0 } } });
    await gearPromotionRepository.release(id, 500);
    expect(await grantedOf(id)).toEqual({ credits: 400, claims: 0 });
  });

  it('counts a missing counter as 0', async () => {
    const id = await createPromotion({ credits: 0, claims: 0 });
    await GearPromotion.collection.updateOne({ key: 'voice-dec' }, { $unset: { granted: '' } });
    await gearPromotionRepository.release(id, 500);
    expect(await grantedOf(id)).toEqual({ credits: 0, claims: 0 });
  });

  it('moves the staff totals with a staff claim only, from a row without them', async () => {
    const id = await createPromotion({ credits: 0, claims: 0 });
    await gearPromotionRepository.reserve(id, 400, new Date(), true);
    await gearPromotionRepository.reserve(id, 300);
    expect(await grantedOf(id)).toEqual({ credits: 700, claims: 2, staffCredits: 400, staffClaims: 1 });

    await gearPromotionRepository.release(id, 300);
    expect(await grantedOf(id)).toEqual({ credits: 400, claims: 1, staffCredits: 400, staffClaims: 1 });
    await gearPromotionRepository.release(id, 400, true);
    expect(await grantedOf(id)).toEqual({ credits: 0, claims: 0, staffCredits: 0, staffClaims: 0 });
  });

  it('floors the staff totals at 0', async () => {
    const id = await createPromotion({ credits: 500, claims: 1 });
    await gearPromotionRepository.release(id, 500, true);
    expect(await grantedOf(id)).toEqual({ credits: 0, claims: 0, staffCredits: 0, staffClaims: 0 });
  });

  it('answers false for a promotion that does not exist', async () => {
    expect(await gearPromotionRepository.release(String(new mongoose.Types.ObjectId()), 500)).toBe(false);
  });
});
