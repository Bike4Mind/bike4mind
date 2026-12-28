import { describe, expect, it, vi } from 'vitest';
import type { CloudWatchClient } from '@aws-sdk/client-cloudwatch';

vi.mock('sst', () => ({ Resource: { App: { name: 'bike4mind', stage: 'production' } } }));

import { activeRefusedRequestAlarm, isRefusedRequestRecheck } from './refusedRequestRecheck';

const NAME = 'bike4mind-production-refused-request-burst';
const now = new Date('2026-11-17T12:30:00.000Z');
const clientWith = (alarm?: object) => {
  const send = vi.fn(async () => ({ MetricAlarms: alarm ? [alarm] : [] }));
  return { client: { send } as unknown as Pick<CloudWatchClient, 'send'>, send };
};

describe('activeRefusedRequestAlarm', () => {
  it('describes the active alarm as of now, with the threshold the sources are measured against', async () => {
    const { client, send } = clientWith({
      AlarmName: NAME,
      StateValue: 'ALARM',
      StateReason: 'Threshold Crossed: 1 datapoint [113.0 (17/11/26 12:00:00)] was greater than the threshold (100.0).',
      Threshold: 100,
      Metrics: [{ Period: 900 }],
    });
    const alarm = await activeRefusedRequestAlarm(now, client);
    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({ input: { AlarmNames: [NAME] } }),
      expect.objectContaining({ abortSignal: expect.any(AbortSignal) })
    );
    expect(alarm).toMatchObject({
      AlarmName: NAME,
      NewStateValue: 'ALARM',
      StateChangeTime: now.toISOString(),
      Trigger: { Threshold: 100, Period: 900 },
    });
    expect(alarm?.NewStateReason).toContain('already active');
    // The reading that set the alarm off belongs to another source.
    expect(alarm?.NewStateReason).not.toContain('113');
  });

  it('is undefined when the alarm is not active or does not exist', async () => {
    expect(await activeRefusedRequestAlarm(now, clientWith({ AlarmName: NAME, StateValue: 'OK' }).client)).toBe(
      undefined
    );
    expect(await activeRefusedRequestAlarm(now, clientWith().client)).toBe(undefined);
  });
});

it('tells the schedule input from an SNS event', () => {
  expect(isRefusedRequestRecheck({ recheck: 'refused-request-burst' })).toBe(true);
  expect(isRefusedRequestRecheck({ Records: [] })).toBe(false);
});
