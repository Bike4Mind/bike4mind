/**
 * Signup abuse alarms on the Next.js server log group: sign-in code sends (hourly ceiling from
 * SIGNUP_CODE_SEND_ALARM_PER_HOUR, unset: no hourly alarm; 5-minute burst ceiling from
 * SIGNUP_CODE_SEND_ALARM_PER_5MIN), signup network cap checks that failed open (any occurrence), and
 * user API key creation (API_KEY_CREATE_ALARM_PER_5MIN).
 */

import { web } from './web';
import { dlqAlarmTopic } from './dlqAlarms';
import { messageFilterPattern } from './logMessageFilterPattern';
import {
  API_KEY_CREATE_BURST_DEFAULT,
  SIGNUP_CODE_SEND_BURST_DEFAULT,
  parseAlarmThreshold,
  parseSignupCodeSendAlarmThreshold,
} from './signupAlarmThreshold';
import { isMonitoredStage as _isMonitoredStage } from '@bike4mind/infra';

const MONITORED_STAGES = ['dev', 'production'] as const;
const isMonitoredStage = _isMonitoredStage($app.stage, MONITORED_STAGES, process.env.ENABLE_MONITORING);

const hourlyThreshold = parseSignupCodeSendAlarmThreshold(process.env.SIGNUP_CODE_SEND_ALARM_PER_HOUR);
const burstThreshold = parseAlarmThreshold(
  'SIGNUP_CODE_SEND_ALARM_PER_5MIN',
  process.env.SIGNUP_CODE_SEND_ALARM_PER_5MIN,
  SIGNUP_CODE_SEND_BURST_DEFAULT
);
const apiKeyThreshold = parseAlarmThreshold(
  'API_KEY_CREATE_ALARM_PER_5MIN',
  process.env.API_KEY_CREATE_ALARM_PER_5MIN,
  API_KEY_CREATE_BURST_DEFAULT
);
const metricNamespace = `${$app.name}/${$app.stage}/Signup`;
const reviewThreshold = parseAlarmThreshold(
  'SIGNUP_GRANT_REVIEW_ALARM_PER_5MIN',
  process.env.SIGNUP_GRANT_REVIEW_ALARM_PER_5MIN
);

if (isMonitoredStage) {
  if (!dlqAlarmTopic) {
    throw new Error('alarm routing requires dlqAlarmTopic');
  }

  if (!web.nodes.server) {
    throw new Error('signup code send alarm requires the Next.js server function');
  }

  const serverLogGroupName = web.nodes.server
    .apply(fn => fn.nodes.logGroup)
    .apply(logGroup => {
      if (!logGroup) throw new Error('Next.js server function is missing its CloudWatch log group');
      return logGroup.name;
    });

  // Slack only (dlqAlarmTopic). OK actions close each episode so the next
  // breach is a fresh ALARM transition and notifies again.
  const actions = [dlqAlarmTopic.arn];

  for (const band of ['full', 'reduced', 'review'] as const) {
    new aws.cloudwatch.LogMetricFilter(`signupGrant${band}Filter`, {
      name: `${$app.name}-${$app.stage}-signup-grant-${band}`,
      logGroupName: serverLogGroupName,
      pattern: messageFilterPattern(`signup-grant-assessed-${band}`),
      metricTransformation: {
        name: `SignupGrant_${band}`,
        namespace: metricNamespace,
        value: '1',
        unit: 'Count',
      },
    });
  }

  if (reviewThreshold !== undefined) {
    new aws.cloudwatch.MetricAlarm('signupGrantReviewBurst', {
      name: `${$app.name}-${$app.stage}-signup-grant-review-burst`,
      alarmDescription: 'Signup grants held for review per 5 minutes at or above the configured ceiling',
      comparisonOperator: 'GreaterThanOrEqualToThreshold',
      evaluationPeriods: 1,
      metricName: 'SignupGrant_review',
      namespace: metricNamespace,
      period: 300,
      statistic: 'Sum',
      threshold: reviewThreshold,
      treatMissingData: 'notBreaching',
      alarmActions: actions,
      okActions: actions,
      tags: { Application: 'Signup', Severity: 'High' },
    });
  }

  new aws.cloudwatch.LogMetricFilter('signupCodeSendsFilter', {
    name: `${$app.name}-${$app.stage}-signup-code-sends`,
    logGroupName: serverLogGroupName,
    pattern: messageFilterPattern('otc-code-dispatched'),
    metricTransformation: {
      name: 'SignupCodeSends',
      namespace: metricNamespace,
      value: '1',
      unit: 'Count',
    },
  });

  // Distinct client IPs behind dispatched codes, read as the rule's UniqueContributors via
  // INSIGHT_RULE_METRIC (a metric filter cannot count distinct values). Raw IP, so IPv6 addresses
  // in one /64 count separately. Counted only, no alarm.
  new aws.cloudwatch.ContributorInsightRule('signupCodeSendSourcesRule', {
    ruleName: `${$app.name}-${$app.stage}-signup-code-send-sources`,
    ruleState: 'ENABLED',
    ruleDefinition: serverLogGroupName.apply(logGroupName =>
      JSON.stringify({
        Schema: { Name: 'CloudWatchLogRule', Version: 1 },
        LogGroupNames: [logGroupName],
        LogFormat: 'JSON',
        Contribution: {
          Keys: ['$.clientIp'],
          Filters: [{ Match: '$.message', In: ['otc-code-dispatched'] }],
        },
        AggregateOn: 'Count',
      })
    ),
  });

  // Sign-in codes issued but not mailed because the address was refused (pages/api/otc/send.ts).
  new aws.cloudwatch.LogMetricFilter('signupCodeSuppressedFilter', {
    name: `${$app.name}-${$app.stage}-signup-code-suppressed`,
    logGroupName: serverLogGroupName,
    pattern: messageFilterPattern('otc-code-suppressed'),
    metricTransformation: {
      name: 'SignupCodeSuppressed',
      namespace: metricNamespace,
      value: '1',
      unit: 'Count',
    },
  });

  // Signup network caps skipped because the settings read or the signup count failed
  // (packages/server-utils/src/auth/signupNetworkLimits.ts). Alarmed by signupLimitFailOpen below.
  new aws.cloudwatch.LogMetricFilter('signupLimitFailOpenFilter', {
    name: `${$app.name}-${$app.stage}-signup-limit-fail-open`,
    logGroupName: serverLogGroupName,
    pattern: messageFilterPattern('signup-limit-failed-open'),
    metricTransformation: {
      name: 'SignupLimitFailOpen',
      namespace: metricNamespace,
      value: '1',
      unit: 'Count',
    },
  });

  // Fixed threshold of 1: the check is expected never to fail, so any occurrence is worth a look.
  new aws.cloudwatch.MetricAlarm('signupLimitFailOpen', {
    name: `${$app.name}-${$app.stage}-signup-limit-fail-open`,
    alarmDescription: 'Signup network cap checks that failed open in the last 5 minutes',
    comparisonOperator: 'GreaterThanOrEqualToThreshold',
    evaluationPeriods: 1,
    metricName: 'SignupLimitFailOpen',
    namespace: metricNamespace,
    period: 300,
    statistic: 'Sum',
    threshold: 1,
    treatMissingData: 'notBreaching',
    alarmActions: actions,
    okActions: actions,
    tags: {
      Application: 'Signup',
      Severity: 'High',
    },
  });

  if (hourlyThreshold !== undefined) {
    new aws.cloudwatch.MetricAlarm('signupCodeSendRate', {
      name: `${$app.name}-${$app.stage}-signup-code-send-rate`,
      alarmDescription: 'Sign-in code email dispatches per hour at or above the configured ceiling',
      comparisonOperator: 'GreaterThanOrEqualToThreshold',
      evaluationPeriods: 1,
      metricName: 'SignupCodeSends',
      namespace: metricNamespace,
      period: 3600,
      statistic: 'Sum',
      threshold: hourlyThreshold,
      treatMissingData: 'notBreaching',
      alarmActions: actions,
      okActions: actions,
      tags: {
        Application: 'Signup',
        Severity: 'Medium',
      },
    });
  }

  new aws.cloudwatch.MetricAlarm('signupCodeSendBurst', {
    name: `${$app.name}-${$app.stage}-signup-code-send-burst`,
    alarmDescription: 'Sign-in code email dispatches per 5 minutes at or above the burst ceiling',
    comparisonOperator: 'GreaterThanOrEqualToThreshold',
    evaluationPeriods: 1,
    metricName: 'SignupCodeSends',
    namespace: metricNamespace,
    period: 300,
    statistic: 'Sum',
    threshold: burstThreshold,
    treatMissingData: 'notBreaching',
    alarmActions: actions,
    okActions: actions,
    tags: {
      Application: 'Signup',
      Severity: 'High',
    },
  });

  new aws.cloudwatch.LogMetricFilter('apiKeyCreationsFilter', {
    name: `${$app.name}-${$app.stage}-api-key-creations`,
    logGroupName: serverLogGroupName,
    pattern: messageFilterPattern('user-api-key-created'),
    metricTransformation: {
      name: 'ApiKeyCreations',
      namespace: metricNamespace,
      value: '1',
      unit: 'Count',
    },
  });

  new aws.cloudwatch.MetricAlarm('apiKeyCreateBurst', {
    name: `${$app.name}-${$app.stage}-api-key-create-burst`,
    alarmDescription: 'User API keys created per 5 minutes at or above the burst ceiling',
    comparisonOperator: 'GreaterThanOrEqualToThreshold',
    evaluationPeriods: 1,
    metricName: 'ApiKeyCreations',
    namespace: metricNamespace,
    period: 300,
    statistic: 'Sum',
    threshold: apiKeyThreshold,
    treatMissingData: 'notBreaching',
    alarmActions: actions,
    okActions: actions,
    tags: {
      Application: 'Signup',
      Severity: 'High',
    },
  });
}
