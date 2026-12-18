import { describe, expect, it } from 'vitest';
import {
  addUtcDays,
  checkedText,
  formatLocal,
  formatUtc,
  formatUtcDay,
  formatWithUtc,
  pluralize,
  utcDay,
} from './format';

describe('format', () => {
  it('formats UTC', () => {
    expect(formatUtc('2026-11-23T19:40:07Z')).toBe('23 Nov 2026, 19:40 UTC');
  });

  it('shows local time with the zone abbreviation and UTC beside it', () => {
    expect(formatLocal('2026-11-23T19:40:07Z', 'America/Los_Angeles')).toMatch(/^23 Nov 2026, 11:40 (GMT-8|PST)$/);
    expect(formatWithUtc('2026-11-23T19:40:07Z', 'America/Los_Angeles')).toMatch(/\(19:40 UTC\)$/);
  });

  it('does not repeat UTC when the local zone is UTC', () => {
    expect(formatWithUtc('2026-11-23T19:40:07Z', 'UTC')).toBe('23 Nov 2026, 19:40 UTC');
  });

  it('returns the input for a value that is not a date', () => {
    expect(formatUtc('nope')).toBe('nope');
    expect(formatWithUtc('nope')).toBe('nope');
    expect(formatUtcDay('nope')).toBe('nope');
  });

  it('works in UTC days', () => {
    expect(utcDay('2026-11-23T23:59:59Z')).toBe('2026-11-23');
    expect(addUtcDays('2026-12-01', -1)).toBe('2026-11-30');
    expect(addUtcDays('2026-02-28', 1)).toBe('2026-03-01');
    expect(formatUtcDay('2026-11-23')).toBe('23 Nov 2026');
  });

  it('pluralizes', () => {
    expect(pluralize(1, 'day')).toBe('1 day');
    expect(pluralize(2, 'day')).toBe('2 days');
    expect(pluralize(0, 'day')).toBe('0 days');
  });

  it('words the checked line by what started the run', () => {
    const at = '2026-11-23T19:40:07Z';
    expect(checkedText(at, 'scheduled', 'UTC')).toBe('Checked 23 Nov 2026, 19:40 UTC (scheduled)');
    expect(checkedText(at, 'manual', 'UTC')).toBe('Checked 23 Nov 2026, 19:40 UTC, run manually by an admin');
    expect(checkedText(at, null, 'UTC')).toBe('Checked 23 Nov 2026, 19:40 UTC');
  });
});
