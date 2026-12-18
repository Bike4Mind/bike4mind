import { describe, expect, it } from 'vitest';
import { formatBasisPoints } from '@bike4mind/common/status';
import { toRollupDoc, toUptimeComponentInput } from './rollup';
import type { DayUptime } from './uptime';

const NOW = new Date('2026-03-10T12:00:00Z');

const result = (overrides: Partial<DayUptime> = {}): DayUptime => ({
  day: '2026-03-10',
  seconds: { operational: 80_000, degraded: 0, partial: 0, major: 400, maintenanceExcluded: 0, unknown: 0 },
  elapsedSeconds: 80_400,
  observedSeconds: 80_400,
  downtimeSeconds: 400,
  uptime: 0.99502,
  barState: 'm',
  incidentIds: ['abcdefghij'],
  ...overrides,
});

describe('toRollupDoc', () => {
  it('maps the computation onto the stored row and expires it 400 days after the day starts', () => {
    expect(toRollupDoc('web-app', result(), NOW)).toEqual({
      componentKey: 'web-app',
      day: '2026-03-10',
      seconds: { operational: 80_000, degraded: 0, partial: 0, major: 400, maintenanceExcluded: 0, unknown: 0 },
      observedSeconds: 80_400,
      downtimeSeconds: 400,
      uptime: 0.99502,
      barState: 'm',
      incidentIds: ['abcdefghij'],
      computedAt: NOW,
      expiresAt: new Date('2027-04-14T00:00:00Z'),
    });
  });

  it('keeps a null uptime', () => {
    expect(toRollupDoc('web-app', result({ uptime: null, barState: 'n' }), NOW)).toMatchObject({
      uptime: null,
      barState: 'n',
    });
  });
});

describe('toUptimeComponentInput', () => {
  const row = (day: string, overrides = {}) => ({
    day,
    barState: 'o' as const,
    uptime: 1 as number | null,
    observedSeconds: 86_400,
    downtimeSeconds: 0,
    incidentIds: [] as string[],
    ...overrides,
  });

  it('converts days to the projection shape, oldest first', () => {
    const input = toUptimeComponentInput(
      'web-app',
      [
        row('2026-03-10', { barState: 'm', uptime: 0.99502, downtimeSeconds: 420, incidentIds: ['abcdefghij'] }),
        row('2026-03-09'),
      ],
      '2026-03-10'
    );
    expect(input.componentKey).toBe('web-app');
    expect(input.days.map(d => d.day)).toEqual(['2026-03-09', '2026-03-10']);
    expect(input.days[1]).toEqual({
      day: '2026-03-10',
      barCode: 'm',
      uptimeBp: 9950,
      downtimeMinutes: 7,
      incidentIds: ['abcdefghij'],
    });
    expect(formatBasisPoints(input.days[1].uptimeBp)).toBe('99.50%');
  });

  it('aggregates over the 90-day window only, from days with data', () => {
    const input = toUptimeComponentInput(
      'web-app',
      [
        row('2025-12-01', { uptime: 0, observedSeconds: 86_400, downtimeSeconds: 86_400, barState: 'm' }),
        row('2026-03-09', { uptime: null, observedSeconds: 100, downtimeSeconds: 100, barState: 'n' }),
        row('2026-03-10', { uptime: 0.5, observedSeconds: 100, downtimeSeconds: 50 }),
        row('2026-03-11'),
      ],
      '2026-03-10'
    );
    expect(input.days.map(d => d.day)).toEqual(['2026-03-09', '2026-03-10']);
    expect(input.days[0]).toMatchObject({ uptimeBp: null, barCode: 'n' });
    expect(input.uptime).toBe(0.5);
  });

  it('has a null uptime when no day has data', () => {
    expect(toUptimeComponentInput('web-app', [], '2026-03-10')).toEqual({
      componentKey: 'web-app',
      uptime: null,
      days: [],
    });
  });
});
