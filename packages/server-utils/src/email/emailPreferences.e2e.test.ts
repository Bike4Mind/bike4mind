import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import mongoose from 'mongoose';
import { EmailCategory } from '@bike4mind/common';
import { User } from '@bike4mind/database/models/auth/UserModel';
import {
  EmailPreferences,
  emailPreferencesRepository,
} from '@bike4mind/database/models/infra/email/EmailPreferencesModel';
import { createMongoServer, MONGO_TEST_TIMEOUT_MS } from '../../../database/src/__test__/createMongoServer';
import { resolveEligibleRecipients } from './emailRecipients';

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

afterEach(async () => {
  await User.collection.deleteMany({});
  await EmailPreferences.collection.deleteMany({});
});

const eligibleEmails = async (category: EmailCategory, userId: string) =>
  (await resolveEligibleRecipients({ filter: null, userIds: [userId], category, staffDomains: [] })).map(r =>
    r.email.toLowerCase()
  );

describe('self-service email preferences feed the send audience', () => {
  it('drops an opted-out category for that user only, and restores it on resubscribe', async () => {
    const { insertedId } = await User.collection.insertOne({
      email: 'Mixed.Case@Example.com',
      username: 'mixed-case',
      deletedAt: null,
    });
    const userId = String(insertedId);

    expect(await eligibleEmails(EmailCategory.NEWSLETTER, userId)).toEqual(['mixed.case@example.com']);

    await emailPreferencesRepository.setCategorySubscribed(
      'Mixed.Case@Example.com',
      userId,
      EmailCategory.NEWSLETTER,
      false
    );
    expect(await eligibleEmails(EmailCategory.NEWSLETTER, userId)).toEqual([]);
    expect(await eligibleEmails(EmailCategory.MARKETING, userId)).toEqual(['mixed.case@example.com']);

    await emailPreferencesRepository.setCategorySubscribed(
      'Mixed.Case@Example.com',
      userId,
      EmailCategory.NEWSLETTER,
      true
    );
    expect(await eligibleEmails(EmailCategory.NEWSLETTER, userId)).toEqual(['mixed.case@example.com']);
  });
});
