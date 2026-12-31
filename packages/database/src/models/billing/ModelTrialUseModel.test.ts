import mongoose from 'mongoose';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createMongoServer, MONGO_TEST_TIMEOUT_MS } from '../../__test__/createMongoServer';
import { ModelTrialUseModel, modelTrialUseRepository } from './ModelTrialUseModel';

vi.setConfig({ testTimeout: MONGO_TEST_TIMEOUT_MS, hookTimeout: MONGO_TEST_TIMEOUT_MS });

let server: Awaited<ReturnType<typeof createMongoServer>>;
beforeAll(async () => {
  server = await createMongoServer();
  await mongoose.connect(server.getUri());
});
afterAll(async () => {
  await mongoose.disconnect();
  await server?.stop();
});
beforeEach(async () => {
  await ModelTrialUseModel.deleteMany({});
});

const claimMany = async (n: number, limit: number) =>
  (await Promise.all(Array.from({ length: n }, () => modelTrialUseRepository.claim('u1', limit)))).filter(Boolean)
    .length;

describe('modelTrialUseRepository', () => {
  it('grants exactly the limit to parallel first claims', async () => {
    expect(await claimMany(25, 3)).toBe(3);
    expect(await modelTrialUseRepository.used('u1')).toBe(3);
  });

  it('grants only what is left to parallel later claims', async () => {
    await modelTrialUseRepository.claim('u1', 3);
    expect(await claimMany(25, 3)).toBe(2);
    expect(await modelTrialUseRepository.used('u1')).toBe(3);
  });

  it('counts each account on its own', async () => {
    await claimMany(3, 3);
    expect(await modelTrialUseRepository.claim('u2', 3)).toBe(true);
    expect(await modelTrialUseRepository.used('u2')).toBe(1);
  });

  it('gives a try back, never below zero', async () => {
    await modelTrialUseRepository.claim('u1', 1);
    await modelTrialUseRepository.giveBack('u1');
    await modelTrialUseRepository.giveBack('u1');
    await modelTrialUseRepository.giveBack('nobody');
    expect(await modelTrialUseRepository.used('u1')).toBe(0);
    expect(await modelTrialUseRepository.used('nobody')).toBe(0);
    expect(await modelTrialUseRepository.claim('u1', 1)).toBe(true);
  });

  it.each([0, -1, Number.NaN])('claims nothing at a limit of %s', async limit => {
    expect(await modelTrialUseRepository.claim('u1', limit)).toBe(false);
    expect(await modelTrialUseRepository.used('u1')).toBe(0);
  });
});
