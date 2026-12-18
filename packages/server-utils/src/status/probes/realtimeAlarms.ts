import { CloudWatchClient, DescribeAlarmsCommand } from '@aws-sdk/client-cloudwatch';
import type { AlarmStateRow, StatusProbe } from '../registry';
import { isAccessDenied, networkErrorClass } from './shared';

let cloudWatchClient: CloudWatchClient | undefined;

export async function readAlarmStates(alarmNames: readonly string[], signal?: AbortSignal): Promise<AlarmStateRow[]> {
  cloudWatchClient ??= new CloudWatchClient({});
  const result = await cloudWatchClient.send(
    new DescribeAlarmsCommand({ AlarmNames: [...alarmNames], AlarmTypes: ['MetricAlarm', 'CompositeAlarm'] }),
    { abortSignal: signal }
  );
  return [...(result.MetricAlarms ?? []), ...(result.CompositeAlarms ?? [])].map(alarm => ({
    state: alarm.StateValue ?? 'INSUFFICIENT_DATA',
  }));
}

// The alarms carry their own evaluation periods, so one firing read is already confirmed; it
// also keeps a firing alarm to major outage within two ticks.
export const realtimeAlarmsProbe: StatusProbe = {
  key: 'alarm.realtime',
  componentKey: 'realtime',
  tier: 'public',
  intervalSec: 60,
  hysteresis: { fail: 1, recover: 2 },
  failImpact: 'major',
  async run(ctx) {
    if (!ctx.realtimeAlarms) return { outcome: 'skipped', errorClass: 'not_configured' };
    const start = ctx.nowMs();
    let rows: AlarmStateRow[];
    try {
      rows = await ctx.realtimeAlarms.states(ctx.signal);
    } catch (error) {
      // An unreadable alarm says nothing about realtime itself.
      if (isAccessDenied(error)) return { outcome: 'skipped', errorClass: 'not_authorized' };
      return {
        outcome: 'skipped',
        errorClass: networkErrorClass(error) === 'timeout' ? 'timeout' : 'alarm_read_failed',
      };
    }
    const latencyMs = ctx.nowMs() - start;
    if (rows.length === 0) return { outcome: 'skipped', errorClass: 'alarm_not_found' };
    const firing = rows.filter(row => row.state === 'ALARM').length;
    if (firing === 0) return { outcome: 'ok', latencyMs };
    return {
      outcome: 'fail',
      latencyMs,
      errorClass: 'alarm_firing',
      errorDetail: `${firing} of ${rows.length} realtime alarms are firing`,
    };
  },
};
