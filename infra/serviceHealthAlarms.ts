/**
 * Long-Running Service Health Monitoring
 *
 * Covers the gap that let a dead ECS service go unnoticed: nothing alarmed on
 * "running task count is below desired". The utilization alarms that Application
 * Auto Scaling creates per service cannot do it, because a service at zero tasks
 * stops emitting utilization metrics entirely and those alarms park in
 * INSUFFICIENT_DATA rather than ALARM.
 *
 * Two complementary signals, both landing on one SNS topic -> Slack:
 *
 *  - TaskFailedToStart events (EventBridge): fires within seconds of ECS failing to
 *    start a task, and carries the reason (denied image pull, missing secret).
 *    Silent while nothing is being started, so it cannot stand alone.
 *  - No-running-tasks alarms (CloudWatch): fires after 10 minutes of total metric
 *    silence per service, whatever the cause. The backstop.
 *
 * Alarm shapes come from buildEcsServiceHealthAlarmSpec in @bike4mind/infra, which
 * documents why the threshold is 0 and why treatMissingData is 'breaching'.
 *
 * Stage-gated: only deployed to `dev` and `production` stages.
 * Set ENABLE_MONITORING=true to opt in for other stages.
 */

import { DEFAULT_LAMBDA_ENVIRONMENT } from './constants';
import { chatCompletion } from './chatCompletion';
import { relay } from './relay';
import { RELAY_ELB_5XX_ALARM_THRESHOLD } from './relayConfig';
import { secrets } from './secrets';
import { alarmSlackMentionFunctionArgs } from './alarmSlackMention';
import { subscriberFanout } from './subscriberFanout';
import { cluster } from './vpc';
import {
  buildEcsServiceHealthAlarmSpec,
  isMonitoredStage as _isMonitoredStage,
  type EcsServiceHealthAlarmDescriptor,
} from '@bike4mind/infra';

const MONITORED_STAGES = ['dev', 'production'] as const;
export const isServiceHealthMonitoredStage = _isMonitoredStage(
  $app.stage,
  MONITORED_STAGES,
  process.env.ENABLE_MONITORING
);
const isMonitoredStage = isServiceHealthMonitoredStage;

/**
 * Shared SNS topic for every long-running-service health signal. Subscribe once to
 * receive both the no-tasks alarms and the TaskFailedToStart events.
 */
export const serviceHealthAlarmTopic = isMonitoredStage ? new sst.aws.SnsTopic('ServiceHealthAlarmTopic') : undefined;

/**
 * The ECS services monitored here. `serviceName` must match the ECS service name,
 * which SST sets to the component name verbatim - keep each entry in sync with the
 * string passed to the corresponding `new sst.aws.Service(...)` call.
 *
 * Referencing the service components (rather than only their names) keeps this list
 * honest: deleting a service breaks this file at compile time instead of leaving a
 * dead alarm that silently never fires.
 *
 * PRECONDITION: only add a service whose task-count floor is at least 1. The alarm reads
 * "no metrics" as "no tasks" as "down", so a service allowed to scale to zero would trip it
 * every time it legitimately idled, and the resulting false pages would train everyone to
 * ignore the one that matters. Every entry below satisfies it: subscriberFanout takes SST's
 * default min=max=1, chatCompletion is min 2 in production and min 1 elsewhere, and the relay is
 * min=max=1. A service
 * that can reach zero needs a different signal, not this one.
 *
 * Preview stages scale both services to zero on a schedule (infra/previewSleep.ts). That module
 * stands down on any stage this file monitors, so keep both gates on isServiceHealthMonitoredStage.
 */
const MONITORED_SERVICES: (EcsServiceHealthAlarmDescriptor & { service: sst.aws.Service })[] = [
  {
    label: 'subscriber-fanout',
    displayName: 'Subscriber Fanout',
    application: 'RealtimeFanout',
    serviceName: 'subscriberFanoutV2',
    service: subscriberFanout,
  },
  {
    label: 'chat-completion',
    displayName: 'Chat Completion',
    application: 'ChatCompletion',
    serviceName: 'ChatCompletion',
    service: chatCompletion,
  },
  // Only on stages that stand the relay up (infra/relay.ts); its floor is 1 task.
  ...(relay
    ? [
        {
          label: 'relay',
          displayName: 'Relay',
          application: 'Relay',
          serviceName: 'Relay',
          service: relay.service,
        },
      ]
    : []),
];

/** The no-tasks alarms that mean realtime updates are down; the status tick reads them (infra/statusProbeAccess.ts). */
const REALTIME_SERVICE_LABELS: readonly string[] = ['subscriber-fanout'];
export const realtimeHealthAlarms: aws.cloudwatch.MetricAlarm[] = [];

if (isMonitoredStage) {
  // Mirrors the DLQ alarm topic wiring: a redrive target so a Slack outage parks the
  // notification for forensics instead of dropping it.
  const serviceHealthHandlerDlq = new aws.sqs.Queue('ServiceHealthAlarmHandlerDlq', {
    messageRetentionSeconds: 14 * 24 * 3600,
  });

  new aws.sqs.QueuePolicy('ServiceHealthAlarmHandlerDlqPolicy', {
    queueUrl: serviceHealthHandlerDlq.url,
    policy: $util.all([serviceHealthHandlerDlq.arn, serviceHealthAlarmTopic!.arn]).apply(([dlqArn, topicArn]) =>
      JSON.stringify({
        Version: '2012-10-17',
        Statement: [
          {
            Effect: 'Allow',
            Principal: { Service: 'sns.amazonaws.com' },
            Action: 'sqs:SendMessage',
            Resource: dlqArn,
            Condition: { ArnEquals: { 'aws:SourceArn': topicArn } },
          },
        ],
      })
    ),
  });

  const mentionArgs = alarmSlackMentionFunctionArgs();
  serviceHealthAlarmTopic!.subscribe(
    {
      handler: 'apps/workers/src/events/serviceHealthAlarmToSlack.handler',
      link: [
        secrets.SLACK_ERROR_REPORTING_WEBHOOK_URL,
        secrets.SLACK_ALARMS_WEBHOOK_URL,
        secrets.SLACK_COST_ALARMS_WEBHOOK_URL,
      ],
      environment: { ...DEFAULT_LAMBDA_ENVIRONMENT, ...mentionArgs.environment },
      permissions: mentionArgs.permissions,
    },
    {
      transform: {
        subscription: {
          redrivePolicy: serviceHealthHandlerDlq.arn.apply(arn => JSON.stringify({ deadLetterTargetArn: arn })),
        },
      },
    }
  );

  // --- Signal 1: a task ECS could not start, with the reason ---

  // A TopicPolicy replaces the topic's default policy, which is what normally lets
  // same-account CloudWatch alarms publish. So both publishers are granted here:
  // EventBridge (signal 1) and CloudWatch alarms (signal 2, plus the alarm-relay DLQ
  // alarms in infra/dlqAlarms.ts). Without the cloudwatch statement an alarm's action
  // fails silently, visible only in its history. SNS rejects a policy whose
  // statements do not each carry a unique Sid, so every statement names one.
  new aws.sns.TopicPolicy('ServiceHealthAlarmTopicPolicy', {
    arn: serviceHealthAlarmTopic!.arn,
    policy: $util
      .all([
        serviceHealthAlarmTopic!.arn,
        aws.getPartitionOutput().partition,
        aws.getRegionOutput().name,
        aws.getCallerIdentityOutput().accountId,
      ])
      .apply(([topicArn, partition, region, accountId]) =>
        JSON.stringify({
          Version: '2012-10-17',
          Statement: [
            {
              Sid: 'AllowEventBridgePublish',
              Effect: 'Allow',
              Principal: { Service: 'events.amazonaws.com' },
              Action: 'sns:Publish',
              Resource: topicArn,
            },
            {
              Sid: 'AllowCloudWatchAlarmPublish',
              Effect: 'Allow',
              Principal: { Service: 'cloudwatch.amazonaws.com' },
              Action: 'sns:Publish',
              Resource: topicArn,
              Condition: { ArnLike: { 'aws:SourceArn': `arn:${partition}:cloudwatch:${region}:${accountId}:alarm:*` } },
            },
          ],
        })
      ),
  });

  // Scoped to this stage's cluster ARN. Preview stages share an account, so an
  // unscoped rule would cross-report every other stage's task failures.
  const taskFailedToStartRule = new aws.cloudwatch.EventRule('EcsTaskFailedToStartRule', {
    name: `${$app.name}-${$app.stage}-ecs-task-failed-to-start`,
    description: 'ECS task could not start (image pull denied, missing secret) - notifies service health Slack',
    eventPattern: cluster.nodes.cluster.arn.apply(clusterArn =>
      JSON.stringify({
        source: ['aws.ecs'],
        'detail-type': ['ECS Task State Change'],
        detail: {
          clusterArn: [clusterArn],
          stopCode: ['TaskFailedToStart'],
        },
      })
    ),
  });

  new aws.cloudwatch.EventTarget('EcsTaskFailedToStartTarget', {
    rule: taskFailedToStartRule.name,
    arn: serviceHealthAlarmTopic!.arn,
  });

  // --- Signal 2: the backstop, per service ---

  for (const monitored of MONITORED_SERVICES) {
    const spec = buildEcsServiceHealthAlarmSpec(monitored, { appName: $app.name, stage: $app.stage });
    const alarm = new aws.cloudwatch.MetricAlarm(spec.resourceName, {
      ...spec.args,
      dimensions: {
        ClusterName: cluster.nodes.cluster.name,
        ServiceName: spec.serviceName,
      },
      alarmActions: [serviceHealthAlarmTopic!.arn],
      okActions: [serviceHealthAlarmTopic!.arn],
    });
    if (REALTIME_SERVICE_LABELS.includes(monitored.label)) realtimeHealthAlarms.push(alarm);
  }

  // --- Relay: the ALB itself failing requests (no healthy target, bad gateway) ---
  // ELB-generated codes only: the relay's own refusals (401/403/429, and 503 before its ticket key
  // is provisioned) are HTTPCode_Target_* and expected, so they never page.
  if (relay) {
    new aws.cloudwatch.MetricAlarm('relay-elb-5xx', {
      name: `${$app.name}-${$app.stage}-relay-elb-5xx`,
      alarmDescription:
        'The relay load balancer is answering 5xx itself (no healthy relay task, or bad gateway): ' +
        'phones and other computers cannot reach their machines. Check the Relay ECS service and its target health.',
      namespace: 'AWS/ApplicationELB',
      metricName: 'HTTPCode_ELB_5XX_Count',
      dimensions: { LoadBalancer: relay.service.nodes.loadBalancer.arnSuffix },
      statistic: 'Sum',
      period: 300,
      evaluationPeriods: 1,
      threshold: RELAY_ELB_5XX_ALARM_THRESHOLD,
      comparisonOperator: 'GreaterThanOrEqualToThreshold',
      treatMissingData: 'notBreaching',
      alarmActions: [serviceHealthAlarmTopic!.arn],
      okActions: [serviceHealthAlarmTopic!.arn],
      tags: { Application: 'Relay', Severity: 'High', MonitoringType: 'ApplicationELB' },
    });
  }
}
