import { describe, expect, it } from 'vitest';
import { isExcludedSessionSummary } from './sessionSummary';

describe('isExcludedSessionSummary', () => {
  it('excludes a session file with no curated-notebook tag', () => {
    expect(isExcludedSessionSummary({ sessionId: 's1', tags: [{ name: 'other' }] })).toBe(true);
    expect(isExcludedSessionSummary({ sessionId: 's1' })).toBe(true);
  });

  it('keeps a curated session file and any file without a session', () => {
    expect(isExcludedSessionSummary({ sessionId: 's1', tags: [{ name: 'curated-notebook' }] })).toBe(false);
    expect(isExcludedSessionSummary({ sessionId: null, tags: [] })).toBe(false);
    expect(isExcludedSessionSummary({})).toBe(false);
  });
});
