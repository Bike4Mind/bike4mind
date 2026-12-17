import { describe, expect, it } from 'vitest';
import { relativeAge, shortLiveUrl } from './artifactFormat';

const NOW = new Date('2026-12-15T12:00:00.000Z');
const ago = (ms: number) => new Date(NOW.getTime() - ms).toISOString();
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

describe('relativeAge', () => {
  it('reads just now, minutes, hours and days under a week', () => {
    expect(relativeAge(ago(20_000), NOW)).toBe('just now');
    expect(relativeAge(ago(5 * MINUTE), NOW)).toBe('5m ago');
    expect(relativeAge(ago(2 * HOUR + 10 * MINUTE), NOW)).toBe('2h ago');
    expect(relativeAge(ago(3 * DAY + HOUR), NOW)).toBe('3d ago');
  });

  it('switches to a date at seven days, with the year only outside the current one', () => {
    expect(relativeAge('2026-12-08T10:00:00.000Z', NOW)).toBe('Dec 8');
    expect(relativeAge('2025-12-09T10:00:00.000Z', NOW)).toBe('Dec 9, 2025');
  });

  it('is empty for a missing or unreadable time, and never negative for a future one', () => {
    expect(relativeAge(null, NOW)).toBe('');
    expect(relativeAge('not a date', NOW)).toBe('');
    expect(relativeAge(new Date(NOW.getTime() + HOUR).toISOString(), NOW)).toBe('just now');
  });
});

describe('shortLiveUrl', () => {
  it('keeps the host and first two segments, elides the middle, and keeps the slug', () => {
    expect(shortLiveUrl('https://app.bike4mind.com/p/u/64f0c0ffee/my-slug')).toBe(
      'app.bike4mind.com/p/u/\u2026/my-slug'
    );
  });

  it('leaves a short path whole', () => {
    expect(shortLiveUrl('https://app.bike4mind.com/p/r/7Hk2qX')).toBe('app.bike4mind.com/p/r/7Hk2qX');
  });

  it('copes with a relative path', () => {
    expect(shortLiveUrl('/p/u/user/a-page')).toBe('/p/u/\u2026/a-page');
  });
});
