// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from 'vitest';
import { markSessionJoined, sessionJoinedAt } from './joinedSession';

beforeEach(() => sessionStorage.clear());

describe('joinedSession', () => {
  it('answers for the notebook just joined, as often as asked', () => {
    markSessionJoined('s1', 1_000);
    expect(sessionJoinedAt('s2', 2_000)).toBeNull();
    expect(sessionJoinedAt('s1', 2_000)).toBe(1_000);
    expect(sessionJoinedAt('s1', 3_000)).toBe(1_000);
  });

  it('stops answering once the join is old, and for anything that is not its own note', () => {
    markSessionJoined('s1', 1_000);
    expect(sessionJoinedAt('s1', 62_000)).toBeNull();
    sessionStorage.setItem('b4m:joined-session', 'not json');
    expect(sessionJoinedAt('s1', 2_000)).toBeNull();
  });
});
