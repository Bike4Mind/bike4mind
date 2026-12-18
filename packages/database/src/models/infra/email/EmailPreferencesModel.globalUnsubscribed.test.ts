import { describe, it, expect } from 'vitest';
import { emailPreferencesRepository as repo } from './EmailPreferencesModel';
import { setupMongoTest } from '../../../__test__/utils';

describe('EmailPreferencesRepository.findGloballyUnsubscribedEmails', () => {
  setupMongoTest();

  it('returns only the addresses with a global unsubscribe, matching any case', async () => {
    await repo.globalUnsubscribe('Out@Example.com');
    await repo.findOrCreate('in@example.com');
    await repo.unsubscribeFromCategory('cat@example.com', 'marketing' as never);

    const found = await repo.findGloballyUnsubscribedEmails([
      'OUT@example.com',
      'in@example.com',
      'cat@example.com',
      'none@example.com',
    ]);
    expect(found).toEqual(['out@example.com']);
  });

  it('short-circuits on an empty list', async () => {
    expect(await repo.findGloballyUnsubscribedEmails([])).toEqual([]);
  });
});
