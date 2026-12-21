import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import mongoose from 'mongoose';
import { EmailCategory } from '@bike4mind/common';
import { User } from '@bike4mind/database/models/auth/UserModel';
import { EmailPreferences } from '@bike4mind/database/models/infra/email/EmailPreferencesModel';
import { createMongoServer, MONGO_TEST_TIMEOUT_MS } from '../../../database/src/__test__/createMongoServer';
import { AUDIENCE_CENSUS_BUCKETS, computeAudienceCensus } from './audienceCensus';
import { InternalStaffDomainsNotConfiguredError, resolveEligibleRecipients } from './emailRecipients';

vi.setConfig({ testTimeout: MONGO_TEST_TIMEOUT_MS, hookTimeout: MONGO_TEST_TIMEOUT_MS });

const staffDomains = ['staff.example'];
const category = EmailCategory.PRODUCT_UPDATE;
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

// Raw inserts, as in emailRecipients.e2e.test.ts; `username` only satisfies its unique index.
let seeded = 0;
const seedUsers = (users: Array<Record<string, unknown>>) =>
  User.collection.insertMany(users.map(user => ({ deletedAt: null, username: `census-${++seeded}`, ...user })));

const active = { emailVerified: true, firstValueAt: new Date(), lastActiveAt: new Date() };

describe('computeAudienceCensus', () => {
  it('returns all zeros when there are no users', async () => {
    const census = await computeAudienceCensus({ staffDomains, category });

    expect(census).toEqual({
      total: 0,
      buckets: Object.fromEntries(AUDIENCE_CENSUS_BUCKETS.map(name => [name, 0])),
      activeUsers: 0,
      mailable: 0,
      category,
    });
  });

  it('puts each live user in exactly one first-match bucket and counts the mailable segment', async () => {
    const orgId = new mongoose.Types.ObjectId();
    await seedUsers([
      { email: '' },
      { isBanned: true },
      { email: 'banned@other.example', isBanned: true, isSynthetic: true },
      { email: 'bot@other.example', isSynthetic: true, isInternal: true },
      { email: 'system@other.example', isSystem: true },
      { email: 'persona@other.example', isPersona: true },
      { email: 'flagged@other.example', isInternal: true, organizationId: orgId },
      { email: 'Ann@STAFF.example', organizationId: orgId, ...active },
      { email: 'lookalike@notstaff.example', organizationId: orgId, ...active },
      { email: 'never@other.example' },
      { email: 'emptylogins@other.example', loginRecords: [] },
      { email: 'oauth@other.example', ...active },
      { email: 'coded@other.example', loginRecords: [{ createdAt: new Date() }] },
      { email: 'unsub@other.example', ...active },
      { email: 'gone@other.example', deletedAt: new Date(), ...active },
    ]);
    await EmailPreferences.collection.insertOne({
      email: 'unsub@other.example',
      unsubscribedCategories: [category],
      globalUnsubscribe: false,
      unsubscribeToken: 'census-token',
    });

    const census = await computeAudienceCensus({ staffDomains, category });

    expect(census.buckets).toEqual({
      noEmail: 2,
      banned: 1,
      syntheticOrSystem: 3,
      internal: 2,
      clientOrg: 1,
      neverLoggedIn: 2,
      loggedIn: 3,
    });
    expect(census.total).toBe(14);
    expect(Object.values(census.buckets).reduce((sum, n) => sum + n, 0)).toBe(census.total);
    // The segment admits lookalike (org member), oauth and unsub; coded has no first answer.
    expect(census.activeUsers).toBe(3);
    expect(census.mailable).toBe(2);
    const sendable = await resolveEligibleRecipients({
      filter: { segment: 'logged_in_users' },
      category,
      staffDomains,
    });
    expect(census.mailable).toBe(sendable.length);
    expect(JSON.stringify(census)).not.toMatch(/@/);
  });

  it('throws instead of dropping the internal bucket when no staff domain is configured', async () => {
    await seedUsers([{ email: 'ann@staff.example' }]);

    await expect(computeAudienceCensus({ staffDomains: [], category })).rejects.toThrow(
      InternalStaffDomainsNotConfiguredError
    );
  });
});
