import { StandardUnit } from '@aws-sdk/client-cloudwatch';
import { STATUS_PAGE_METRICS, STATUS_PAGE_NAMESPACE } from '@bike4mind/infra';
import { emitMetrics } from '../utils/cloudwatch';

export { STATUS_PAGE_METRICS, STATUS_PAGE_NAMESPACE };

export interface StatusMetricDatum {
  name: (typeof STATUS_PAGE_METRICS)[keyof typeof STATUS_PAGE_METRICS];
  value: number;
}

/** Receives a tick's datapoints; the self-host worker passes a no-op because it has no CloudWatch. */
export type StatusMetricSink = (data: StatusMetricDatum[]) => Promise<void>;

export const noopMetricSink: StatusMetricSink = async () => undefined;

/** Never throws: emitMetrics logs its own failures. Dimensionless, so the alarms must be too. */
export const cloudWatchMetricSink: StatusMetricSink = async data => {
  await emitMetrics(
    STATUS_PAGE_NAMESPACE,
    data.map(datum => ({ name: datum.name, value: datum.value, unit: StandardUnit.Count }))
  );
};

/** Emitted every probe run, zeros included, so the alarm can tell "none" from "no tick". */
export function impairmentMetric(count: number): StatusMetricDatum {
  return { name: STATUS_PAGE_METRICS.UnacknowledgedImpairments, value: count };
}

export function publishSucceededMetric(): StatusMetricDatum {
  return { name: STATUS_PAGE_METRICS.PublishSucceeded, value: 1 };
}

/** Reported when the watcher is deployed but its file is missing or unreadable, so the stale alarm still fires. */
export const EXTERNAL_CHECK_MISSING_AGE_SECONDS = 86_400;

/** Seconds since the off-app watcher last wrote external.json; the stale alarm reads its minimum. */
export function externalCheckAgeMetric(seconds: number): StatusMetricDatum {
  return { name: STATUS_PAGE_METRICS.ExternalCheckAgeSeconds, value: seconds };
}
