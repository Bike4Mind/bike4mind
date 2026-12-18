import { describe, it, expect } from 'vitest';
import { EmailCategory } from '@bike4mind/common';
import { EmailPreferences, emailPreferencesRepository as repo } from './EmailPreferencesModel';
import { setupMongoTest } from '../../../__test__/utils';

/** Marks an address as SES-suppressed the way the bounce/complaint handler does: globalUnsubscribe plus suppressedAt. */
const suppress = async (email: string, reason: 'bounce' | 'complaint') => {
  await repo.findOrCreate(email);
  await EmailPreferences.updateOne(
    { email },
    { $set: { globalUnsubscribe: true, suppressedAt: new Date('2026-01-02T00:00:00Z'), suppressionReason: reason } }
  );
};

describe('EmailPreferencesRepository re-subscribe', () => {
  setupMongoTest();

  it('resubscribeToCategory removes only that category, matching any case', async () => {
    await repo.unsubscribeFromCategory('reader@example.com', EmailCategory.NEWSLETTER);
    await repo.unsubscribeFromCategory('reader@example.com', EmailCategory.MARKETING);

    await repo.resubscribeToCategory('Reader@Example.com', EmailCategory.NEWSLETTER);

    const prefs = await repo.findByEmail('reader@example.com');
    expect(prefs?.unsubscribedCategories).toEqual([EmailCategory.MARKETING]);
  });

  it('resubscribeToCategory on an unknown address creates nothing', async () => {
    await repo.resubscribeToCategory('nobody@example.com', EmailCategory.NEWSLETTER);
    expect(await repo.findByEmail('nobody@example.com')).toBeNull();
  });

  it("clearGlobalUnsubscribe clears a reader's own global unsubscribe and keeps their category choices", async () => {
    await repo.unsubscribeFromCategory('reader@example.com', EmailCategory.MARKETING);
    await repo.globalUnsubscribe('reader@example.com');

    expect(await repo.clearGlobalUnsubscribe('READER@example.com')).toEqual({ ok: true });

    const prefs = await repo.findByEmail('reader@example.com');
    expect(prefs).toMatchObject({ globalUnsubscribe: false, unsubscribedCategories: [EmailCategory.MARKETING] });
    expect(await repo.findGloballyUnsubscribedEmails(['reader@example.com'])).toEqual([]);
  });

  it('clearGlobalUnsubscribe is a no-op success for an unknown address', async () => {
    expect(await repo.clearGlobalUnsubscribe('nobody@example.com')).toEqual({ ok: true });
    expect(await repo.findByEmail('nobody@example.com')).toBeNull();
  });

  it.each(['bounce', 'complaint'] as const)(
    'clearGlobalUnsubscribe refuses an address suppressed by a %s',
    async reason => {
      await suppress('stopped@example.com', reason);

      expect(await repo.clearGlobalUnsubscribe('stopped@example.com')).toEqual({ ok: false, reason: 'suppressed' });

      const prefs = await repo.findByEmail('stopped@example.com');
      expect(prefs).toMatchObject({ globalUnsubscribe: true, suppressionReason: reason });
      expect(await repo.findGloballyUnsubscribedEmails(['stopped@example.com'])).toEqual(['stopped@example.com']);
    }
  );

  it('unsubscribeFromCategory gives each new address its own unsubscribe token', async () => {
    await EmailPreferences.init();
    await repo.unsubscribeFromCategory('first@example.com', EmailCategory.NEWSLETTER);
    await repo.unsubscribeFromCategory('second@example.com', EmailCategory.NEWSLETTER);

    const [first, second] = await Promise.all([
      repo.findByEmail('first@example.com'),
      repo.findByEmail('second@example.com'),
    ]);
    expect(first?.unsubscribeToken).toBeTruthy();
    expect(second?.unsubscribeToken).toBeTruthy();
    expect(first?.unsubscribeToken).not.toBe(second?.unsubscribeToken);
  });

  it('records which email link made the latest unsubscribe, and forgets it on any other unsubscribe', async () => {
    await repo.globalUnsubscribe('reader@example.com', 'attempt-1');
    expect((await repo.findByEmail('reader@example.com'))?.unsubscribedViaAttemptId).toBe('attempt-1');

    await repo.unsubscribeFromCategory('reader@example.com', EmailCategory.NEWSLETTER, 'attempt-2');
    expect((await repo.findByEmail('reader@example.com'))?.unsubscribedViaAttemptId).toBe('attempt-2');

    await repo.unsubscribeFromCategory('reader@example.com', EmailCategory.MARKETING);
    const prefs = await repo.findByEmail('reader@example.com');
    expect(prefs?.unsubscribedViaAttemptId).toBeUndefined();
    expect(prefs?.unsubscribedAt).toBeInstanceOf(Date);
  });
});
