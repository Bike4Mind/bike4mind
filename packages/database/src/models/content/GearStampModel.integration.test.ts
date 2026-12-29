import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import mongoose from 'mongoose';
import { createMongoServer, MONGO_TEST_TIMEOUT_MS } from '../../__test__/createMongoServer';
import { GearStamp, gearStampRepository } from './GearStampModel';

vi.setConfig({ testTimeout: MONGO_TEST_TIMEOUT_MS, hookTimeout: MONGO_TEST_TIMEOUT_MS });

let server: Awaited<ReturnType<typeof createMongoServer>>;

beforeAll(async () => {
  server = await createMongoServer();
  await mongoose.connect(server.getUri());
  await GearStamp.init();
});

afterAll(async () => {
  await mongoose.disconnect();
  await server.stop();
});

afterEach(async () => {
  await GearStamp.collection.deleteMany({});
});

describe('GearStampRepository.stamp', () => {
  it('says whether this call wrote the row, and keeps one row', async () => {
    expect(await gearStampRepository.stamp('u1', 'websearch')).toBe(true);
    expect(await gearStampRepository.stamp('u1', 'websearch')).toBe(false);
    expect(await gearStampRepository.stamp('u2', 'websearch')).toBe(true);
    expect(await gearStampRepository.stampedKeys('u1')).toEqual(new Set(['websearch']));
    expect(await GearStamp.countDocuments({ userId: 'u1' })).toBe(1);
  });

  it('lets exactly one of several concurrent calls write it', async () => {
    const written = await Promise.all(
      Array.from({ length: 8 }, () => gearStampRepository.stamp('u1', 'unlocked:voice'))
    );
    expect(written.filter(Boolean)).toHaveLength(1);
  });
});
