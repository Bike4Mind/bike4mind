import { describe, it, expect } from 'vitest';
import { ConflictError, EmailCategory } from '@bike4mind/common';
import { EmailPreferences, emailPreferencesRepository as repo } from './EmailPreferencesModel';
import { setupMongoTest } from '../../../__test__/utils';

describe('EmailPreferencesRepository self-service updates', () => {
  setupMongoTest();

  it('creates the row on first toggle with a token, the user id and the lowercased address', async () => {
    const prefs = await repo.setCategorySubscribed('Me@Example.com', 'user-1', EmailCategory.NEWSLETTER, false);

    expect(prefs).toMatchObject({
      email: 'me@example.com',
      userId: 'user-1',
      globalUnsubscribe: false,
      unsubscribedCategories: [EmailCategory.NEWSLETTER],
    });
    expect(prefs.unsubscribeToken).toEqual(expect.any(String));
    expect(await EmailPreferences.countDocuments({})).toBe(1);
  });

  it('adds and removes a category without duplicates, keeping a stored transactional opt-out', async () => {
    await EmailPreferences.collection.insertOne({
      email: 'me@example.com',
      unsubscribeToken: 'token-1',
      unsubscribedCategories: [EmailCategory.TRANSACTIONAL],
      globalUnsubscribe: false,
    });

    await repo.setCategorySubscribed('me@example.com', 'user-1', EmailCategory.NEWSLETTER, false);
    const twice = await repo.setCategorySubscribed('ME@example.com', 'user-1', EmailCategory.NEWSLETTER, false);
    expect(twice.unsubscribedCategories).toEqual([EmailCategory.TRANSACTIONAL, EmailCategory.NEWSLETTER]);
    expect(twice.userId).toBe('user-1');
    expect(twice.unsubscribeToken).toBe('token-1');

    const back = await repo.setCategorySubscribed('me@example.com', 'user-1', EmailCategory.NEWSLETTER, true);
    expect(back.unsubscribedCategories).toEqual([EmailCategory.TRANSACTIONAL]);
  });

  it('does not overwrite a user id already on the row', async () => {
    await repo.setCategorySubscribed('me@example.com', 'user-1', EmailCategory.MARKETING, false);
    const prefs = await repo.setCategorySubscribed('me@example.com', 'user-2', EmailCategory.MARKETING, true);
    expect(prefs.userId).toBe('user-1');
  });

  it('turns the global opt-out on and off', async () => {
    const on = await repo.setGlobalUnsubscribe('me@example.com', 'user-1', true);
    expect(on.globalUnsubscribe).toBe(true);

    const off = await repo.setGlobalUnsubscribe('me@example.com', 'user-1', false);
    expect(off.globalUnsubscribe).toBe(false);
  });

  it('refuses to lift a bounce/complaint suppression and leaves the row untouched', async () => {
    await EmailPreferences.collection.insertOne({
      email: 'me@example.com',
      unsubscribeToken: 'token-1',
      unsubscribedCategories: [],
      globalUnsubscribe: true,
      suppressedAt: new Date(),
    });

    await expect(repo.setGlobalUnsubscribe('Me@example.com', 'user-1', false)).rejects.toBeInstanceOf(ConflictError);

    const row = await EmailPreferences.collection.findOne({ email: 'me@example.com' });
    expect(row).toMatchObject({ globalUnsubscribe: true, suppressedAt: expect.any(Date) });
    expect(await EmailPreferences.countDocuments({})).toBe(1);
    expect(await repo.findByEmail('me@example.com')).toMatchObject({ suppressedAt: expect.any(Date) });
  });
});
