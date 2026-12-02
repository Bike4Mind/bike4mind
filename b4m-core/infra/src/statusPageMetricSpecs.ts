/**
 * CloudWatch names the status tick emits (server-utils status/metrics.ts) and the alarms read.
 * Renaming a value starts a new series and orphans the old history.
 */
export const STATUS_PAGE_NAMESPACE = 'Lumina5/StatusPage';

export const STATUS_PAGE_METRICS = {
  PublishSucceeded: 'PublishSucceeded',
  UnacknowledgedImpairments: 'UnacknowledgedImpairments',
} as const;

export type StatusPageMetricName = (typeof STATUS_PAGE_METRICS)[keyof typeof STATUS_PAGE_METRICS];
