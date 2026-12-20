import { describe, it, expect } from 'vitest';
import { EmailCategory } from '@bike4mind/common';
import { emailPreferencesRepository as repo } from './EmailPreferencesModel';
import { setupMongoTest } from '../../../__test__/utils';

const at = new Date('2026-01-02T00:00:00Z');

describe('EmailPreferencesRepository.suppress', () => {
  setupMongoTest();

  it('creates a globally unsubscribed record for an unknown address, so campaign filters skip it', async () => {
    await repo.suppress('Bounced@Example.com', 'bounce', at);

    const prefs = await repo.findByEmail('bounced@example.com');
    expect(prefs).toMatchObject({
      globalUnsubscribe: true,
      suppressionReason: 'bounce',
      suppressedAt: at,
      unsubscribedAt: at,
    });
    expect(prefs?.unsubscribeToken).toEqual(expect.any(String));
    expect(await repo.findGloballyUnsubscribedEmails(['BOUNCED@example.com'])).toEqual(['bounced@example.com']);
  });

  it("keeps a reader's own preferences and the first reason, and is idempotent", async () => {
    await repo.findOrCreate('reader@example.com', 'user-1');
    await repo.unsubscribeFromCategory('reader@example.com', EmailCategory.MARKETING);
    const before = await repo.findByEmail('reader@example.com');

    await repo.suppress('reader@example.com', 'complaint', at);
    await repo.suppress('reader@example.com', 'bounce', new Date('2026-02-01T00:00:00Z'));

    const after = await repo.findByEmail('reader@example.com');
    expect(after).toMatchObject({
      userId: 'user-1',
      globalUnsubscribe: true,
      suppressionReason: 'complaint',
      suppressedAt: at,
      unsubscribeToken: before?.unsubscribeToken,
      unsubscribedCategories: before?.unsubscribedCategories,
      unsubscribedAt: before?.unsubscribedAt,
    });
  });
});
