import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import mongoose from 'mongoose';
import { EmailCategory } from '@bike4mind/common';
import { User } from '@bike4mind/database/models/auth/UserModel';
import { Session } from '@bike4mind/database/models/auth/SessionModel';
import { Quest } from '@bike4mind/database/models/content/QuestModel';
import {
  EmailPreferences,
  emailPreferencesRepository,
} from '@bike4mind/database/models/infra/email/EmailPreferencesModel';
import { createMongoServer, MONGO_TEST_TIMEOUT_MS } from '../../../database/src/__test__/createMongoServer';
import {
  filterUnsubscribed,
  InternalStaffDomainsNotConfiguredError,
  isLoggedInUsersAudienceMember,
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
  await Session.collection.deleteMany({});
  await Quest.collection.deleteMany({});
  await EmailPreferences.collection.deleteMany({});
});

// Raw inserts: the segment query only reads these fields, and the full User schema needs many more.
// `username` is only there for its unique index, which rejects a second missing value; the
// logged_in_users tests also seed users with no email, so it cannot come from the address.
let seededUserCount = 0;
const seedUsers = (users: Array<Record<string, unknown>>) =>
  User.collection.insertMany(users.map(user => ({ deletedAt: null, username: `user-${++seededUserCount}`, ...user })));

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

describe('resolveRecipientsFromFilter - logged_in_users segment', () => {
  const signedUp = new Date('2026-11-01T00:00:00Z');
  const answered = new Date('2026-12-01T00:00:00Z');
  const member = (email: string, extra: Record<string, unknown> = {}) => ({
    email,
    emailVerified: true,
    createdAt: signedUp,
    firstValueAt: answered,
    ...extra,
  });

  it('keeps a live customer who got a chat answer', async () => {
    await seedUsers([member('ann@other.example', { name: 'Ann' })]);

    const recipients = await resolveRecipientsFromFilter({ segment: 'logged_in_users' }, { staffDomains });

    expect(recipients).toEqual([expect.objectContaining({ type: 'user', email: 'ann@other.example', name: 'Ann' })]);
  });

  it.each<[string, Record<string, unknown>]>([
    ['has no email', { email: null }],
    ['has an empty email', { email: '' }],
    ['has an unverified email', { emailVerified: false }],
    ['is deleted', { deletedAt: new Date() }],
    ['never got a chat answer', { firstValueAt: null }],
    ['signed in but never got a chat answer', { firstValueAt: null, lastActiveAt: new Date() }],
    ['is banned', { isBanned: true }],
    ['has a payment dispute pending', { disputePending: true }],
    ['is suspended by moderation', { moderation: { status: 'suspended' } }],
    ['is synthetic', { isSynthetic: true }],
    ['is a system account', { isSystem: true }],
    ['is a persona', { isPersona: true }],
    ['is flagged internal', { isInternal: true }],
    ['is marked partner', { accountSegment: 'partner' }],
    ['has a deletion scheduled', { deletion: { scheduledFor: new Date(), requestedAt: new Date() } }],
    ['is on a staff domain', { email: 'Staffer@STAFF.example' }],
    ['is on a second staff domain', { email: 'staffer@sister.example' }],
  ])('excludes a user who %s', async (_reason, override) => {
    await seedUsers([member('keep@other.example'), member('drop@other.example', override)]);

    const recipients = await resolveRecipientsFromFilter({ segment: 'logged_in_users' }, { staffDomains });

    expect(emailsOf(recipients)).toEqual(['keep@other.example']);
  });

  it('keeps users whose optional flags are explicitly false or another value', async () => {
    await seedUsers([
      member('a@other.example', { isBanned: false, isSynthetic: false, isPersona: false, isInternal: false }),
      member('b@other.example', { moderation: { status: 'throttled' }, disputePending: false }),
      member('c@lookalike-staff.example'),
    ]);

    const recipients = await resolveRecipientsFromFilter({ segment: 'logged_in_users' }, { staffDomains });

    expect(emailsOf(recipients)).toEqual(['a@other.example', 'b@other.example', 'c@lookalike-staff.example']);
  });

  it('throws instead of sending to staff when no staff domain is configured', async () => {
    await seedUsers([member('ann@other.example')]);

    await expect(resolveRecipientsFromFilter({ segment: 'logged_in_users' }, { staffDomains: [] })).rejects.toThrow(
      InternalStaffDomainsNotConfiguredError
    );
  });

  it('counts the eligible audience after unsubscribes, the number the picker and send confirmation show', async () => {
    await seedUsers([
      member('ann@other.example'),
      member('bob@other.example'),
      member('cy@other.example'),
      member('dee@other.example'),
      member('staff@staff.example'),
      { email: 'never@other.example', lastActiveAt: new Date() },
    ]);
    await EmailPreferences.collection.insertMany([
      { email: 'ann@other.example', globalUnsubscribe: true, unsubscribedCategories: [], unsubscribeToken: 't1' },
      {
        email: 'bob@other.example',
        globalUnsubscribe: false,
        unsubscribedCategories: [EmailCategory.NEWSLETTER],
        unsubscribeToken: 't2',
      },
    ]);

    const eligible = await resolveEligibleRecipients({
      filter: { segment: 'logged_in_users' },
      category: EmailCategory.NEWSLETTER,
      staffDomains,
    });

    expect(emailsOf(eligible)).toEqual(['cy@other.example', 'dee@other.example']);
  });

  describe('accounts older than the firstValueAt stamp', () => {
    const olderAccount = (email: string, extra: Record<string, unknown> = {}) =>
      member(email, { createdAt: new Date('2026-03-01T00:00:00Z'), firstValueAt: null, ...extra });

    // Seeds one user with one chat holding the given quests; returns the user's id.
    const seedChatter = async (user: Record<string, unknown>, quests: Array<Record<string, unknown>>, chat = {}) => {
      const { insertedIds } = await seedUsers([user]);
      const userId = String(insertedIds[0]);
      const { insertedId: sessionId } = await Session.collection.insertOne({ userId, deletedAt: null, ...chat });
      if (quests.length > 0)
        await Quest.collection.insertMany(quests.map(quest => ({ sessionId: String(sessionId), ...quest })));
      return userId;
    };
    const completed = { status: 'done', type: 'message' };

    it('keeps one who got a completed answer before the stamp existed', async () => {
      await seedChatter(olderAccount('old@other.example'), [completed]);

      const recipients = await resolveRecipientsFromFilter({ segment: 'logged_in_users' }, { staffDomains });

      expect(emailsOf(recipients)).toEqual(['old@other.example']);
    });

    it('keeps one with no createdAt and one whose answered chat was deleted', async () => {
      await seedChatter(olderAccount('nodate@other.example', { createdAt: null }), [completed]);
      await seedChatter(olderAccount('deleted-chat@other.example'), [completed], { deletedAt: new Date() });

      const recipients = await resolveRecipientsFromFilter({ segment: 'logged_in_users' }, { staffDomains });

      expect(emailsOf(recipients)).toEqual(['deleted-chat@other.example', 'nodate@other.example']);
    });

    it('excludes one with no chats, or whose quests failed or never finished', async () => {
      await seedUsers([olderAccount('no-chats@other.example')]);
      await seedChatter(olderAccount('empty-chat@other.example'), []);
      await seedChatter(olderAccount('failed@other.example'), [
        { status: 'done', type: 'error' },
        { status: 'running', type: 'message' },
        { status: 'stopped', type: 'message' },
      ]);

      const recipients = await resolveRecipientsFromFilter({ segment: 'logged_in_users' }, { staffDomains });

      expect(recipients).toEqual([]);
    });

    it('still applies every other exclusion to an older account that answered', async () => {
      await seedChatter(olderAccount('banned@other.example', { isBanned: true }), [completed]);
      await seedChatter(olderAccount('unverified@other.example', { emailVerified: false }), [completed]);

      const recipients = await resolveRecipientsFromFilter({ segment: 'logged_in_users' }, { staffDomains });

      expect(recipients).toEqual([]);
    });
  });

  it('pages through every member', async () => {
    await seedUsers(Array.from({ length: 1001 }, (_, i) => member(`user${i}@other.example`)));

    const recipients = await resolveRecipientsFromFilter({ segment: 'logged_in_users' }, { staffDomains });

    expect(new Set(emailsOf(recipients)).size).toBe(1001);
  });
});

describe('isLoggedInUsersAudienceMember', () => {
  const base = { email: 'ann@other.example', emailVerified: true, firstValueAt: new Date() };

  it('accepts a customer who got a chat answer and rejects one who never did', () => {
    expect(isLoggedInUsersAudienceMember(base, staffDomains)).toBe(true);
    expect(isLoggedInUsersAudienceMember({ ...base, firstValueAt: null }, staffDomains)).toBe(false);
  });

  it('accepts a completed answer found in chat history in place of firstValueAt', () => {
    expect(isLoggedInUsersAudienceMember({ ...base, firstValueAt: null }, staffDomains, true)).toBe(true);
  });

  it('rejects an unverified email', () => {
    expect(isLoggedInUsersAudienceMember({ ...base, emailVerified: false }, staffDomains)).toBe(false);
    expect(isLoggedInUsersAudienceMember({ ...base, emailVerified: null }, staffDomains)).toBe(false);
  });

  it('rejects staff-domain addresses case-insensitively', () => {
    expect(isLoggedInUsersAudienceMember({ ...base, email: 'Ann@Staff.Example' }, staffDomains)).toBe(false);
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

  it('exclude an address SES feedback suppressed (bounce or complaint), whatever its case', async () => {
    await seedUsers([{ email: 'Ann@staff.example' }, { email: 'bob@staff.example' }, { email: 'cy@staff.example' }]);
    const at = new Date('2026-01-02T00:00:00Z');
    await emailPreferencesRepository.suppress('ANN@staff.example', 'bounce', at);
    await emailPreferencesRepository.suppress('bob@staff.example', 'complaint', at);

    const eligible = await resolveEligibleRecipients({
      filter: { segment: 'internal_staff' },
      category: EmailCategory.NEWSLETTER,
      staffDomains,
    });
    expect(emailsOf(eligible)).toEqual(['cy@staff.example']);
  });
});
