import { describe, expect, it } from 'vitest';
import { searchAdminSettings } from './adminSettingSearch';

const none: ReadonlySet<string> = new Set();
const keys = (query: string, hidden: ReadonlySet<string> = none) =>
  searchAdminSettings(query, hidden).map(definition => definition.key);

describe('searchAdminSettings', () => {
  it('returns nothing for a blank query', () => {
    expect(keys('   ')).toEqual([]);
  });

  it('matches by key, name and description', () => {
    expect(keys('turnstileEnabled')).toContain('turnstileEnabled');
    expect(keys('Require Turnstile on Email Sign-in')).toContain('turnstileEnabled');
    expect(keys('challenge before a sign-in code is emailed')).toContain('turnstileEnabled');
  });

  it('ranks an exact name match first', () => {
    expect(keys('require turnstile on email sign-in')[0]).toBe('turnstileEnabled');
  });

  it('never returns a stage-hidden key', () => {
    expect(keys('turnstileEnabled', new Set(['turnstileEnabled']))).not.toContain('turnstileEnabled');
  });

  it('caps the result count', () => {
    expect(keys('a').length).toBeLessThanOrEqual(8);
  });
});
