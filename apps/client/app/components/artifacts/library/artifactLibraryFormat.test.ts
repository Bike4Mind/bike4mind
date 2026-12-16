import { describe, expect, it } from 'vitest';
import { formatRelativeDate, shortLiveUrl } from './artifactLibraryFormat';

describe('formatRelativeDate', () => {
  const now = new Date('2026-12-15T12:00:00Z');
  const ago = (ms: number) => new Date(now.getTime() - ms);

  it.each([
    [0, 'just now'],
    [59_000, 'just now'],
    [5 * 60_000, '5m ago'],
    [59 * 60_000, '59m ago'],
    [2 * 3_600_000, '2h ago'],
    [23 * 3_600_000, '23h ago'],
    [3 * 86_400_000, '3d ago'],
    [6 * 86_400_000 + 3_600_000, '6d ago'],
  ])('%ims ago reads %s', (elapsed, expected) => {
    expect(formatRelativeDate(ago(elapsed), now)).toBe(expected);
  });

  it('falls back to the date after a week, with the year only when it differs', () => {
    expect(formatRelativeDate('2026-12-06T12:00:00Z', now)).toBe('Dec 6');
    expect(formatRelativeDate('2025-12-09T12:00:00Z', now)).toBe('Dec 9, 2025');
  });

  it('reads a time slightly in the future as just now', () => {
    expect(formatRelativeDate(new Date(now.getTime() + 5_000), now)).toBe('just now');
  });
});

describe('shortLiveUrl', () => {
  const origin = 'https://app.bike4mind.com';

  it('elides the middle of a long path', () => {
    expect(shortLiveUrl('/p/u/user-1/my-slug', origin)).toBe('app.bike4mind.com/p/u/\u2026/my-slug');
    expect(shortLiveUrl('https://app.bike4mind.com/p/o/org-1/team/page', origin)).toBe(
      'app.bike4mind.com/p/o/\u2026/page'
    );
  });

  it('keeps a short path whole', () => {
    expect(shortLiveUrl('/p/r/7Hk2qX', origin)).toBe('app.bike4mind.com/p/r/7Hk2qX');
  });
});
