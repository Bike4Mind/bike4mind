import { beforeEach, describe, expect, it, vi } from 'vitest';

const { emitMetrics } = vi.hoisted(() => ({ emitMetrics: vi.fn(async (..._args: unknown[]) => undefined) }));
vi.mock('../utils/cloudwatch', () => ({ emitMetrics }));

import {
  cloudWatchMetricSink,
  impairmentMetric,
  noopMetricSink,
  publishSucceededMetric,
  externalCheckAgeMetric,
  STATUS_PAGE_METRICS,
  STATUS_PAGE_NAMESPACE,
} from './metrics';

beforeEach(() => emitMetrics.mockClear());

describe('status metrics', () => {
  it('uses the namespace and names the alarms read', () => {
    expect(STATUS_PAGE_NAMESPACE).toBe('Lumina5/StatusPage');
    expect(STATUS_PAGE_METRICS).toEqual({
      ExternalCheckAgeSeconds: 'ExternalCheckAgeSeconds',
      PublishSucceeded: 'PublishSucceeded',
      UnacknowledgedImpairments: 'UnacknowledgedImpairments',
    });
  });

  it('builds the datapoints', () => {
    expect(externalCheckAgeMetric(42)).toEqual({ name: 'ExternalCheckAgeSeconds', value: 42 });
    expect(impairmentMetric(0)).toEqual({ name: 'UnacknowledgedImpairments', value: 0 });
    expect(impairmentMetric(4)).toEqual({ name: 'UnacknowledgedImpairments', value: 4 });
    expect(publishSucceededMetric()).toEqual({ name: 'PublishSucceeded', value: 1 });
  });

  it('sends dimensionless counts to CloudWatch', async () => {
    await cloudWatchMetricSink([impairmentMetric(2), publishSucceededMetric()]);

    expect(emitMetrics).toHaveBeenCalledTimes(1);
    expect(emitMetrics).toHaveBeenCalledWith('Lumina5/StatusPage', [
      { name: 'UnacknowledgedImpairments', value: 2, unit: 'Count' },
      { name: 'PublishSucceeded', value: 1, unit: 'Count' },
    ]);
  });

  it('does nothing in the no-op sink that self-host uses', async () => {
    await noopMetricSink([impairmentMetric(1)]);
    expect(emitMetrics).not.toHaveBeenCalled();
  });
});
