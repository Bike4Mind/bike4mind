import { describe, expect, it } from 'vitest';
import { decideIntervalAction, intervalExpiresAt } from './intervals';

const T0 = new Date('2026-03-10T10:00:00Z');
const after = (seconds: number) => new Date(T0.getTime() + seconds * 1000);
const open = (state: 'operational' | 'major_outage' | 'unknown' = 'operational') => ({ state, lastConfirmedAt: T0 });

describe('decideIntervalAction', () => {
  it('opens the first interval', () => {
    expect(decideIntervalAction(null, 'operational', T0)).toEqual({ type: 'open', state: 'operational', at: T0 });
  });

  it('extends on an unchanged state inside the gap limit, 150 s included', () => {
    expect(decideIntervalAction(open(), 'operational', after(60))).toEqual({ type: 'extend', at: after(60) });
    expect(decideIntervalAction(open(), 'operational', after(150)).type).toBe('extend');
  });

  it('closes and opens on a state change', () => {
    expect(decideIntervalAction(open(), 'major_outage', after(60))).toEqual({
      type: 'change',
      state: 'major_outage',
      at: after(60),
    });
    expect(decideIntervalAction(open('unknown'), 'operational', after(150)).type).toBe('change');
  });

  it('closes at lastConfirmedAt + 150 s and opens a new interval when the state is unchanged', () => {
    expect(decideIntervalAction(open(), 'operational', after(151))).toEqual({
      type: 'gap',
      state: 'operational',
      closeAt: after(150),
      at: after(151),
    });
    expect(decideIntervalAction(open(), 'operational', after(3600))).toMatchObject({
      type: 'gap',
      closeAt: after(150),
    });
  });

  it('a gap wins over a state change', () => {
    expect(decideIntervalAction(open(), 'major_outage', after(900))).toEqual({
      type: 'gap',
      state: 'major_outage',
      closeAt: after(150),
      at: after(900),
    });
  });
});

describe('intervalExpiresAt', () => {
  it('is 400 days after the interval starts', () => {
    expect(intervalExpiresAt(new Date('2026-01-01T00:00:00Z')).toISOString()).toBe('2027-02-05T00:00:00.000Z');
  });
});
