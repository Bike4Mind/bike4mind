import { describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_CAMPAIGN_TIME_ZONE,
  formatCampaignDeadline,
  formatCampaignShort,
  formatLocalEquivalent,
  isValidTimeZone,
  isoToZonedWallTime,
  sameOffsetAt,
  zonedWallTimeToIso,
} from './campaignTimeZone';

const CHICAGO = 'America/Chicago';
const NEW_YORK = 'America/New_York';

describe('isValidTimeZone', () => {
  it.each([CHICAGO, NEW_YORK, 'Asia/Manila', 'UTC', 'Asia/Calcutta', 'US/Central', 'Etc/UTC'])('accepts %s', tz => {
    expect(isValidTimeZone(tz)).toBe(true);
  });

  it.each([
    '',
    'Mars/Base',
    'utc',
    'america/chicago',
    'us/central',
    'etc/utc',
    'America/CHICAGO',
    '+05:00',
    42,
    null,
    undefined,
  ])('rejects %s', tz => {
    expect(isValidTimeZone(tz)).toBe(false);
  });

  it('defaults to a valid zone', () => {
    expect(DEFAULT_CAMPAIGN_TIME_ZONE).toBe(CHICAGO);
    expect(isValidTimeZone(DEFAULT_CAMPAIGN_TIME_ZONE)).toBe(true);
  });
});

describe('zonedWallTimeToIso / isoToZonedWallTime', () => {
  it('reads the wall time in the given zone, not the host zone', () => {
    expect(zonedWallTimeToIso('2026-12-21T12:00', CHICAGO)).toBe('2026-12-21T18:00:00.000Z');
    expect(zonedWallTimeToIso('2026-12-21T12:00', NEW_YORK)).toBe('2026-12-21T17:00:00.000Z');
    expect(isoToZonedWallTime('2026-12-21T18:00:00.000Z', CHICAGO)).toBe('2026-12-21T12:00');
  });

  it('returns undefined for empty or malformed input', () => {
    expect(zonedWallTimeToIso('', CHICAGO)).toBeUndefined();
    expect(zonedWallTimeToIso('12/21/2026 12:00', CHICAGO)).toBeUndefined();
  });

  it('moves a time inside the spring-forward gap forward by the gap', () => {
    const iso = zonedWallTimeToIso('2026-03-08T02:30', CHICAGO);
    expect(iso).toBe('2026-03-08T08:30:00.000Z');
    expect(isoToZonedWallTime(iso!, CHICAGO)).toBe('2026-03-08T03:30');
  });

  it('resolves a repeated fall-back time to its standard-time occurrence', () => {
    expect(zonedWallTimeToIso('2026-11-01T01:30', CHICAGO)).toBe('2026-11-01T07:30:00.000Z');
    expect(zonedWallTimeToIso('2026-11-01T01:30', NEW_YORK)).toBe('2026-11-01T06:30:00.000Z');
  });

  it('resolves the gap and the repeat the same way whatever the current date', () => {
    vi.useFakeTimers();
    try {
      for (const now of ['2026-07-01T12:00:00Z', '2027-01-15T12:00:00Z']) {
        vi.setSystemTime(new Date(now));
        expect(zonedWallTimeToIso('2026-11-01T01:30', CHICAGO)).toBe('2026-11-01T07:30:00.000Z');
        expect(zonedWallTimeToIso('2026-03-08T02:30', CHICAGO)).toBe('2026-03-08T08:30:00.000Z');
        expect(zonedWallTimeToIso('2026-07-04T09:00', NEW_YORK)).toBe('2026-07-04T13:00:00.000Z');
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it('crosses a year boundary', () => {
    expect(zonedWallTimeToIso('2026-12-31T23:30', CHICAGO)).toBe('2027-01-01T05:30:00.000Z');
    expect(isoToZonedWallTime('2027-01-01T05:30:00.000Z', CHICAGO)).toBe('2026-12-31T23:30');
  });

  // Every wall hour on both 2026 DST days survives wall -> ISO -> wall, except the hour the clock skips.
  it.each([CHICAGO, NEW_YORK])('round-trips every existing hour across both DST days in %s', tz => {
    for (const day of ['2026-03-08', '2026-11-01']) {
      for (let hour = 0; hour < 24; hour++) {
        const wall = `${day}T${String(hour).padStart(2, '0')}:15`;
        const back = isoToZonedWallTime(zonedWallTimeToIso(wall, tz)!, tz);
        const skipped = day === '2026-03-08' && hour === 2;
        expect(back).toBe(skipped ? `${day}T03:15` : wall);
      }
    }
  });
});

describe('formatters', () => {
  const deadline = new Date('2026-12-21T18:00:00.000Z');

  it('formats a deadline in the campaign zone without the Intl " at " join', () => {
    expect(formatCampaignDeadline(deadline, CHICAGO)).toBe('Monday, December 21, 2026, 12:00 PM CT');
    expect(formatCampaignDeadline(deadline, NEW_YORK)).toBe('Monday, December 21, 2026, 1:00 PM ET');
  });

  it('formats the short claim-by line', () => {
    expect(formatCampaignShort(new Date('2027-01-03T05:59:00.000Z'), CHICAGO)).toBe('Sat, Jan 2, 11:59 PM CT');
  });

  it('uses whatever name Intl gives a zone with no generic abbreviation', () => {
    const text = formatCampaignDeadline(deadline, 'Asia/Manila');
    expect(text).toMatch(/^Tuesday, December 22, 2026, 2:00 AM \S/);
    expect(text).not.toContain(' at ');
  });

  it('formats the viewer-local equivalent with its UTC offset', () => {
    expect(formatLocalEquivalent(new Date('2026-12-26T05:59:00.000Z'), 'Asia/Manila')).toBe(
      'Sat Dec 26, 1:59 PM your time (GMT+8)'
    );
  });
});

describe('sameOffsetAt', () => {
  const winter = new Date('2026-12-21T18:00:00.000Z');

  it('treats aliases and same-offset zones as equal', () => {
    expect(sameOffsetAt(winter, CHICAGO, 'US/Central')).toBe(true);
    expect(sameOffsetAt(winter, CHICAGO, 'America/Mexico_City')).toBe(true);
  });

  it('distinguishes zones whose offsets differ at that instant', () => {
    expect(sameOffsetAt(winter, CHICAGO, NEW_YORK)).toBe(false);
    // Regina keeps CST all year: equal to Chicago in winter, an hour off in summer.
    expect(sameOffsetAt(winter, CHICAGO, 'America/Regina')).toBe(true);
    expect(sameOffsetAt(new Date('2026-07-01T18:00:00.000Z'), CHICAGO, 'America/Regina')).toBe(false);
  });
});
