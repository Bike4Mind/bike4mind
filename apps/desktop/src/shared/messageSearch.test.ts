import { describe, expect, it } from 'vitest';
import { MESSAGE_SEARCH_DEFAULT, resolveMessageSearch } from './messageSearch';

describe('message search preference', () => {
  it('ships off until the user turns it on', () => {
    expect(MESSAGE_SEARCH_DEFAULT).toBe(false);
    expect(resolveMessageSearch(undefined)).toBe(MESSAGE_SEARCH_DEFAULT);
    expect(resolveMessageSearch(true)).toBe(true);
    expect(resolveMessageSearch(false)).toBe(false);
  });
});
