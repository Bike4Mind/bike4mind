import { describe, it, expect } from 'vitest';
import { canLinkResubscribe, EmailCategory } from '@bike4mind/common';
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

  describe('through an email link', () => {
    const SENT_AT = new Date('2026-03-01T00:00:00Z');
    const link = { attemptId: 'attempt-1', sentAt: SENT_AT };
    const optOut = async (at: Date, via?: string) => {
      await repo.unsubscribeFromCategory('reader@example.com', EmailCategory.NEWSLETTER, via);
      await repo.globalUnsubscribe('reader@example.com', via);
      await EmailPreferences.updateOne({ email: 'reader@example.com' }, { $set: { unsubscribedAt: at } });
    };

    it('refuses both re-subscribes when an unsubscribe made elsewhere lands after the email, and changes nothing', async () => {
      // The intervening unsubscribe is already on the row when the conditional write runs.
      await optOut(new Date('2026-04-01T00:00:00Z'));

      expect(await repo.resubscribeToCategory('reader@example.com', EmailCategory.NEWSLETTER, link)).toEqual({
        ok: false,
        reason: 'stale_link',
      });
      expect(await repo.clearGlobalUnsubscribe('reader@example.com', link)).toEqual({
        ok: false,
        reason: 'stale_link',
      });
      const prefs = await repo.findByEmail('reader@example.com');
      expect(prefs?.unsubscribedCategories).toEqual([EmailCategory.NEWSLETTER]);
      expect(prefs?.globalUnsubscribe).toBe(true);
    });

    it('lets the link undo an unsubscribe it made itself, though its email is older', async () => {
      await optOut(new Date('2026-04-01T00:00:00Z'), 'attempt-1');

      expect(await repo.resubscribeToCategory('reader@example.com', EmailCategory.NEWSLETTER, link)).toEqual({
        ok: true,
      });
      expect(await repo.clearGlobalUnsubscribe('reader@example.com', link)).toEqual({ ok: true });
      const prefs = await repo.findByEmail('reader@example.com');
      expect(prefs?.unsubscribedCategories).toEqual([]);
      expect(prefs?.globalUnsubscribe).toBe(false);
    });

    it('lets a link from an email sent after the unsubscribe through', async () => {
      await optOut(new Date('2026-02-01T00:00:00Z'), 'attempt-0');

      expect(await repo.clearGlobalUnsubscribe('reader@example.com', link)).toEqual({ ok: true });
    });

    it('still reports a suppression, not a stale link, for a suppressed address', async () => {
      await suppress('reader@example.com', 'bounce');
      expect(await repo.clearGlobalUnsubscribe('reader@example.com', link)).toEqual({
        ok: false,
        reason: 'suppressed',
      });
    });
  });

  describe('canLinkResubscribe agrees with resubscribeToCategory', () => {
    const SENT_AT = new Date('2026-03-01T00:00:00Z');
    const link = { attemptId: 'attempt-1', sentAt: SENT_AT };

    const checkAgreement = async (email: string) => {
      const prefs = await repo.findByEmail(email);
      const result = await repo.resubscribeToCategory(email, EmailCategory.NEWSLETTER, link);
      expect(result.ok).toBe(canLinkResubscribe(prefs, link));
      return result;
    };

    it('agrees when there is no unsubscribedAt', async () => {
      await repo.findOrCreate('no-unsub@example.com');
      expect(await checkAgreement('no-unsub@example.com')).toEqual({ ok: true });
    });

    it('agrees when unsubscribedAt is earlier than the link email', async () => {
      await repo.findOrCreate('earlier@example.com');
      await EmailPreferences.updateOne(
        { email: 'earlier@example.com' },
        {
          $set: {
            unsubscribedAt: new Date('2026-02-01T00:00:00Z'),
            unsubscribedCategories: [EmailCategory.NEWSLETTER],
          },
        }
      );
      expect(await checkAgreement('earlier@example.com')).toEqual({ ok: true });
    });

    it('agrees when a later unsubscribe was made by another link', async () => {
      await repo.findOrCreate('other-link@example.com');
      await EmailPreferences.updateOne(
        { email: 'other-link@example.com' },
        {
          $set: {
            unsubscribedAt: new Date('2026-04-01T00:00:00Z'),
            unsubscribedViaAttemptId: 'attempt-other',
            unsubscribedCategories: [EmailCategory.NEWSLETTER],
          },
        }
      );
      expect(await checkAgreement('other-link@example.com')).toEqual({ ok: false, reason: 'stale_link' });
    });

    it('agrees when a later unsubscribe was made by no link at all', async () => {
      await repo.findOrCreate('no-link@example.com');
      await EmailPreferences.updateOne(
        { email: 'no-link@example.com' },
        {
          $set: {
            unsubscribedAt: new Date('2026-04-01T00:00:00Z'),
            unsubscribedCategories: [EmailCategory.NEWSLETTER],
          },
        }
      );
      expect(await checkAgreement('no-link@example.com')).toEqual({ ok: false, reason: 'stale_link' });
    });

    it('agrees when a later unsubscribe was made by this same link', async () => {
      await repo.findOrCreate('same-link@example.com');
      await EmailPreferences.updateOne(
        { email: 'same-link@example.com' },
        {
          $set: {
            unsubscribedAt: new Date('2026-04-01T00:00:00Z'),
            unsubscribedViaAttemptId: link.attemptId,
            unsubscribedCategories: [EmailCategory.NEWSLETTER],
          },
        }
      );
      expect(await checkAgreement('same-link@example.com')).toEqual({ ok: true });
    });

    it('agrees when there is no preferences row at all', async () => {
      expect(await checkAgreement('nobody-resub@example.com')).toEqual({ ok: true });
    });
  });
});
