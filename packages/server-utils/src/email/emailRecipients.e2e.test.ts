import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import mongoose from 'mongoose';
import { EmailCategory } from '@bike4mind/common';
import { User } from '@bike4mind/database/models/auth/UserModel';
import { EmailPreferences } from '@bike4mind/database/models/infra/email/EmailPreferencesModel';
import { createMongoServer, MONGO_TEST_TIMEOUT_MS } from '../../../database/src/__test__/createMongoServer';
import {
  filterUnsubscribed,
  InternalStaffDomainsNotConfiguredError,
  resolveEligibleRecipients,
  resolveRecipientsFromFilter,
} from './emailRecipients';

vi.setConfig({ testTimeout: MONGO_TEST_TIMEOUT_MS, hookTimeout: MONGO_TEST_TIMEOUT_MS });

const staffDomains = ['staff.example', 'sister.example'];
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

// Raw inserts: the segment query only reads these fields, and the full User schema needs many more.
// `username` is unique, so each seed gets its own.
const seedUsers = (users: Array<{ email: string } & Record<string, unknown>>) =>
  User.collection.insertMany(users.map(user => ({ deletedAt: null, username: user.email.toLowerCase(), ...user })));

const emailsOf = (recipients: Array<{ email: string }>) => recipients.map(r => r.email.toLowerCase()).sort();

describe('resolveRecipientsFromFilter - internal_staff segment', () => {
  it('returns live, non-synthetic users on a staff domain and nobody else', async () => {
    await seedUsers([
      { email: 'ann@staff.example', name: 'Ann' },
      { email: 'Bob@SISTER.example' },
      { email: 'bot@staff.example', isSynthetic: true },
      { email: 'gone@staff.example', deletedAt: new Date() },
      { email: 'customer@other.example' },
      { email: 'lookalike@notstaff.example' },
      { email: 'admin@other.example', isAdmin: true },
    ]);

    const recipients = await resolveRecipientsFromFilter({ segment: 'internal_staff' }, { staffDomains });

    expect(emailsOf(recipients)).toEqual(['ann@staff.example', 'bob@sister.example']);
    expect(recipients.find(r => r.email === 'ann@staff.example')).toMatchObject({ type: 'user', name: 'Ann' });
  });

  it('throws instead of widening the audience when no staff domain is configured', async () => {
    await seedUsers([{ email: 'ann@staff.example' }, { email: 'customer@other.example' }]);

    await expect(resolveRecipientsFromFilter({ segment: 'internal_staff' }, { staffDomains: [] })).rejects.toThrow(
      InternalStaffDomainsNotConfiguredError
    );
  });

  it('unions hand-picked addresses with the segment, deduped by lowercased email', async () => {
    await seedUsers([{ email: 'ann@staff.example' }]);

    const recipients = await resolveRecipientsFromFilter(
      { segment: 'internal_staff', specificEmails: ['ANN@staff.example', 'guest@other.example'] },
      { staffDomains }
    );

    expect(emailsOf(recipients)).toEqual(['ann@staff.example', 'guest@other.example']);
  });
});

describe('unsubscribes', () => {
  it('drop staff who unsubscribed globally or from the category', async () => {
    await seedUsers([{ email: 'ann@staff.example' }, { email: 'bob@staff.example' }, { email: 'cy@staff.example' }]);
    await EmailPreferences.collection.insertMany([
      { email: 'ann@staff.example', globalUnsubscribe: true, unsubscribedCategories: [], unsubscribeToken: 't1' },
      {
        email: 'bob@staff.example',
        globalUnsubscribe: false,
        unsubscribedCategories: [EmailCategory.NEWSLETTER],
        unsubscribeToken: 't2',
      },
    ]);

    const recipients = await resolveRecipientsFromFilter({ segment: 'internal_staff' }, { staffDomains });
    expect(emailsOf(await filterUnsubscribed(recipients, EmailCategory.NEWSLETTER))).toEqual(['cy@staff.example']);
    expect(emailsOf(await filterUnsubscribed(recipients, EmailCategory.MARKETING))).toEqual([
      'bob@staff.example',
      'cy@staff.example',
    ]);
  });

  it('apply to resolveEligibleRecipients, the count the send routes confirm', async () => {
    await seedUsers([{ email: 'ann@staff.example' }, { email: 'bob@staff.example' }]);
    await EmailPreferences.collection.insertOne({
      email: 'ann@staff.example',
      globalUnsubscribe: true,
      unsubscribedCategories: [],
      unsubscribeToken: 't1',
    });

    const eligible = await resolveEligibleRecipients({
      filter: { segment: 'internal_staff' },
      category: EmailCategory.NEWSLETTER,
      staffDomains,
    });
    expect(emailsOf(eligible)).toEqual(['bob@staff.example']);
  });
});
