/**
 * Rechecks an active refused-request burst alarm on a schedule. CloudWatch notifies only when an
 * alarm changes state, so a source that crosses the threshold while another one holds the alarm
 * active gets no notification of its own.
 */
import { CloudWatchClient, DescribeAlarmsCommand } from '@aws-sdk/client-cloudwatch';
import { Resource } from 'sst';

import type { CloudWatchAlarmPayload } from './cloudwatchAlarmTypes';

/** The schedule's input; must match the EventTarget input in infra/dlqAlarms.ts. */
export const REFUSED_REQUEST_RECHECK = 'refused-request-burst';
export type RefusedRequestRecheckEvent = { recheck: typeof REFUSED_REQUEST_RECHECK };

const REQUEST_TIMEOUT_MS = 5_000;

export const isRefusedRequestRecheck = (event: object): event is RefusedRequestRecheckEvent =>
  'recheck' in event && event.recheck === REFUSED_REQUEST_RECHECK;

let defaultClient: CloudWatchClient | undefined;

/** The alarm as if it had just fired, or undefined when it is not active. */
export async function activeRefusedRequestAlarm(
  now: Date,
  client: Pick<CloudWatchClient, 'send'> = (defaultClient ??= new CloudWatchClient({ maxAttempts: 2 }))
): Promise<CloudWatchAlarmPayload | undefined> {
  const { MetricAlarms } = await client.send(
    // Named in infra/refusedRequestAlarms.ts.
    new DescribeAlarmsCommand({
      AlarmNames: [`${Resource.App.name}-${Resource.App.stage}-${REFUSED_REQUEST_RECHECK}`],
    }),
    { abortSignal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) }
  );
  const alarm = MetricAlarms?.[0];
  if (!alarm?.AlarmName || alarm.StateValue !== 'ALARM') return undefined;
  return {
    AlarmName: alarm.AlarmName,
    AlarmDescription: alarm.AlarmDescription,
    AlarmArn: alarm.AlarmArn,
    NewStateValue: 'ALARM',
    OldStateValue: 'ALARM',
    // The alarm's own reason describes the source that set it off, not the one this post is for.
    NewStateReason: `The alarm was already active when the first source listed below reached ${alarm.Threshold} refused requests in 15 minutes or changed a lot.`,
    StateChangeTime: now.toISOString(),
    Trigger: { Threshold: alarm.Threshold, Period: alarm.Metrics?.[0]?.Period },
  };
}
