import { describe, expect, it, vi } from 'vitest';
import type { AlarmStateRow } from '../registry';
import { realtimeAlarmsProbe } from './realtimeAlarms';
import { clock, makeContext } from './__fixtures__/context';

const alarms = (...states: string[]) => ({
  states: vi.fn(async (): Promise<AlarmStateRow[]> => states.map(state => ({ state }))),
});

describe('alarm.realtime', () => {
  it('is a public-tier major probe on realtime that trips on one firing read', () => {
    expect(realtimeAlarmsProbe).toMatchObject({
      key: 'alarm.realtime',
      componentKey: 'realtime',
      tier: 'public',
      intervalSec: 60,
      hysteresis: { fail: 1, recover: 2 },
      failImpact: 'major',
    });
  });

  it('is skipped without alarms', async () => {
    expect(await realtimeAlarmsProbe.run(makeContext())).toEqual({ outcome: 'skipped', errorClass: 'not_configured' });
  });

  it.each([
    [['OK'], 'ok'],
    [['INSUFFICIENT_DATA'], 'ok'],
    [['OK', 'ALARM'], 'fail'],
    [['ALARM'], 'fail'],
  ])('%j is %s', async (states, outcome) => {
    const result = await realtimeAlarmsProbe.run(
      makeContext({ realtimeAlarms: alarms(...states), nowMs: clock(0, 8) })
    );
    expect(result).toMatchObject({ outcome, latencyMs: 8 });
  });

  it('names how many alarms fire, never which', async () => {
    const result = await realtimeAlarmsProbe.run(makeContext({ realtimeAlarms: alarms('ALARM', 'OK') }));
    expect(result).toMatchObject({
      errorClass: 'alarm_firing',
      errorDetail: '1 of 2 realtime alarms are firing',
    });
  });

  it('is skipped when no configured alarm exists', async () => {
    expect(await realtimeAlarmsProbe.run(makeContext({ realtimeAlarms: alarms() }))).toEqual({
      outcome: 'skipped',
      errorClass: 'alarm_not_found',
    });
  });

  it('passes the signal to the read', async () => {
    const target = alarms('OK');
    const signal = new AbortController().signal;
    await realtimeAlarmsProbe.run(makeContext({ realtimeAlarms: target, signal }));
    expect(target.states).toHaveBeenCalledWith(signal);
  });

  it.each([
    ['an SDK error', new Error('sdk-internal-detail-7f3a'), 'alarm_read_failed'],
    ['a timeout', Object.assign(new Error('x'), { name: 'AbortError' }), 'timeout'],
    ['a missing grant', Object.assign(new Error('x'), { name: 'AccessDeniedException' }), 'not_authorized'],
  ])('an unreadable alarm (%s) is skipped, never an outage', async (_name, error, errorClass) => {
    const result = await realtimeAlarmsProbe.run(
      makeContext({ realtimeAlarms: { states: async () => Promise.reject(error) } })
    );
    expect(result).toEqual({ outcome: 'skipped', errorClass });
  });
});
