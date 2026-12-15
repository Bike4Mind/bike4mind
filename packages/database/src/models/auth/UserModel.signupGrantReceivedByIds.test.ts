import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest';
import mongoose from 'mongoose';
import type { MongoMemoryServer } from 'mongodb-memory-server';
import { createMongoServer } from '../../__test__/createMongoServer';
import { User, userRepository } from './UserModel';

let mongod: MongoMemoryServer;

beforeAll(async () => {
  mongod = await createMongoServer();
  await mongoose.connect(mongod.getUri());
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongod.stop();
});

afterEach(async () => {
  await User.deleteMany({});
});

const grant = (creditsReleased: number, stage = 'signup') => ({
  stage,
  signupCredits: 100,
  unlockCredits: 900,
  creditsReleased,
  nextCondition: 'verification',
});

const makeUser = async (overrides: Record<string, unknown> = {}) => {
  const user = await User.create({ username: `user-${Math.random()}`, name: 'Test User', ...overrides });
  return String(user._id);
};

describe('UserRepository.signupGrantReceivedByIds', () => {
  it('reports whether each staged grant has paid any credits', async () => {
    const paid = await makeUser({ signupGrant: grant(100) });
    const unpaid = await makeUser({ signupGrant: grant(0) });

    expect(await userRepository.signupGrantReceivedByIds([paid, unpaid])).toEqual({
      [paid]: true,
      [unpaid]: false,
    });
  });

  it('leaves out a grant still pending email verification', async () => {
    const pending = await makeUser({ signupGrant: grant(0, 'pending_email') });
    const unpaid = await makeUser({ signupGrant: grant(0) });

    expect(await userRepository.signupGrantReceivedByIds([pending, unpaid])).toEqual({ [unpaid]: false });
  });

  it('leaves out users without a staged grant and ids that are not users', async () => {
    const legacy = await makeUser();

    expect(
      await userRepository.signupGrantReceivedByIds([legacy, new mongoose.Types.ObjectId().toString(), 'not-an-id'])
    ).toEqual({});
  });
});
