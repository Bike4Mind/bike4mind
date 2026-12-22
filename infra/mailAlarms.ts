/**
 * Alarm on outbound emails the email-send worker gives up on (sign-in codes included). Refusals it leaves
 * to a retry (throttling, server faults) log MAIL_SEND_RETRY_LOG instead and do not count; one that runs out
 * of retries lands in emailEventsDLQ, which pages through its own alarm (infra/dlqAlarms.ts).
 */

import { isMonitoredStage } from '@bike4mind/infra';
import { dlqAlarmTopic } from './dlqAlarms';
import { emailSendSubscription } from './eventBus';

if (isMonitoredStage($app.stage, ['production'], process.env.ENABLE_MONITORING)) {
  if (!dlqAlarmTopic) throw new Error('mail send failure alarm requires dlqAlarmTopic');

  const logGroupName = emailSendSubscription.nodes.function
    .apply(fn => fn.nodes.logGroup)
    .apply(logGroup => {
      if (!logGroup) throw new Error('email-send subscriber function is missing its CloudWatch log group');
      return logGroup.name;
    });
  const namespace = `${$app.name}/${$app.stage}/Mail`;

  new aws.cloudwatch.LogMetricFilter('mailSendFailuresFilter', {
    name: `${$app.name}-${$app.stage}-mail-send-failures`,
    logGroupName,
    // MAIL_SEND_FINAL_FAILURE_LOG in packages/server-utils/src/utils/mailer/sendFailure.ts.
    pattern: '"Email send failed permanently"',
    metricTransformation: { name: 'MailSendFailures', namespace, value: '1', unit: 'Count' },
  });

  new aws.cloudwatch.MetricAlarm('mailSendFailures', {
    name: `${$app.name}-${$app.stage}-mail-send-failures`,
    alarmDescription: 'Outbound emails the mail transport refused for good in the last hour',
    comparisonOperator: 'GreaterThanOrEqualToThreshold',
    threshold: 1,
    metricName: 'MailSendFailures',
    namespace,
    period: 3600,
    evaluationPeriods: 1,
    statistic: 'Sum',
    treatMissingData: 'notBreaching',
    alarmActions: [dlqAlarmTopic.arn],
    okActions: [dlqAlarmTopic.arn],
    tags: { Application: 'Mail', Severity: 'High' },
  });
}
