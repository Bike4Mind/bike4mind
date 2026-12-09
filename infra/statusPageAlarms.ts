import { STATUS_PAGE_METRICS, STATUS_PAGE_NAMESPACE, STATUS_SITE_STAGES } from '@bike4mind/infra';
import { runsScheduledJobs } from './constants';
import { dlqAlarmTopic, oobAlarmTopic } from './dlqAlarms';

const publishSucceeded = {
  namespace: STATUS_PAGE_NAMESPACE,
  metricName: STATUS_PAGE_METRICS.PublishSucceeded,
  statistic: 'Sum',
  period: 300,
  evaluationPeriods: 2,
  comparisonOperator: 'LessThanThreshold',
  threshold: 1,
  // A tick that stops running emits nothing, which is the failure being watched for.
  treatMissingData: 'breaching',
} as const;

const statusPageEnabled = process.env.STATUS_PAGE_ENABLED === 'true';
const statusSiteConfigured = Boolean(process.env.STATUS_PAGE_URL?.trim()) && STATUS_SITE_STAGES.includes($app.stage);
const alarmName = (suffix: string) => `${$app.name}-${$app.stage}-status-page-${suffix}`;

// With a status site the dead-man below reaches Slack too, so a stage never has both.
if (runsScheduledJobs && statusPageEnabled && dlqAlarmTopic && !statusSiteConfigured) {
  new aws.cloudwatch.MetricAlarm('statusPagePublishStalled', {
    ...publishSucceeded,
    name: alarmName('publish-stalled'),
    alarmDescription: 'The status tick has published no snapshot for 10 minutes',
    alarmActions: [dlqAlarmTopic.arn],
    okActions: [dlqAlarmTopic.arn],
    tags: { Application: 'StatusPage', Severity: 'High' },
  });
}

if (statusSiteConfigured) {
  if (!dlqAlarmTopic || !oobAlarmTopic) {
    throw new Error('status page alarms require dlqAlarmTopic and oobAlarmTopic');
  }

  // Independent of STATUS_PAGE_ENABLED: a missing flag or a disabled setting pages instead of going quiet.
  new aws.cloudwatch.MetricAlarm('statusPagePublishStalledEmail', {
    ...publishSucceeded,
    name: alarmName('publish-stalled-email'),
    alarmDescription: 'The status tick has published no snapshot for 10 minutes',
    alarmActions: [dlqAlarmTopic.arn, oobAlarmTopic.arn],
    okActions: [dlqAlarmTopic.arn, oobAlarmTopic.arn],
    tags: { Application: 'StatusPage', Severity: 'Critical' },
  });

  new aws.cloudwatch.MetricAlarm('statusPageUnacknowledgedImpairment', {
    name: alarmName('unacknowledged-impairment'),
    alarmDescription: 'A public component is impaired and no published incident lists it',
    namespace: STATUS_PAGE_NAMESPACE,
    metricName: STATUS_PAGE_METRICS.UnacknowledgedImpairments,
    statistic: 'Maximum',
    period: 60,
    evaluationPeriods: 1,
    comparisonOperator: 'GreaterThanOrEqualToThreshold',
    threshold: 1,
    // The dead-man alarm covers a tick that stops emitting.
    treatMissingData: 'notBreaching',
    alarmActions: [dlqAlarmTopic.arn, oobAlarmTopic.arn],
    okActions: [dlqAlarmTopic.arn],
    tags: { Application: 'StatusPage', Severity: 'Critical' },
  });
}

// Only where infra/statusExternalWatch.ts deploys the watcher. The tick reports how old its last file is, and a
// large age when the file is missing or unreadable, so a watcher that never wrote still fires this.
if (statusSiteConfigured && dlqAlarmTopic && process.env.STATUS_EXTERNAL_WATCH_REGION?.trim()) {
  new aws.cloudwatch.MetricAlarm('statusPageExternalCheckStale', {
    name: alarmName('external-check-stale'),
    alarmDescription: 'The off-app status check has not written a readable external.json for about 10 minutes',
    namespace: STATUS_PAGE_NAMESPACE,
    metricName: STATUS_PAGE_METRICS.ExternalCheckAgeSeconds,
    statistic: 'Minimum',
    period: 60,
    // Age passes 300 s five minutes after the last write and must hold five periods: about 10 minutes in all.
    evaluationPeriods: 5,
    comparisonOperator: 'GreaterThanThreshold',
    threshold: 300,
    // The publish dead-man covers a tick that stops emitting.
    treatMissingData: 'notBreaching',
    alarmActions: [dlqAlarmTopic.arn],
    okActions: [dlqAlarmTopic.arn],
    tags: { Application: 'StatusPage', Severity: 'High' },
  });
}
