/**
 * CloudWatch Alarms for Application Health Monitoring
 *
 * Monitors operational health for What's New generation,
 * webhook delivery, integration health probes, and API rate limits.
 *
 * DLQ-specific alarms are defined separately in dlqAlarms.ts.
 *
 * Stage-gated: Only deployed to the `production` stage.
 * Set ENABLE_MONITORING=true to opt in for other stages (e.g., PR previews
 * that touch alarm/dashboard code).
 */

import {
  accountDeletionSweep,
  lakeDigest,
  dataLakeVectorIndexKeepWarmCron,
  disposableDomainRefreshCron,
  torExitRefresh,
  modelDiscoveryCronEnabled,
  modelDiscoveryFunction,
  modelDiscoveryStalenessFunction,
  signupDomainHoldTriageCron,
  spendMonitor,
  voiceHoldSweepCron,
  briefScheduleReconcileCron,
  personaExpirySweepCron,
} from './cron';
import { whatsNewGenerationQueueSubscription, webhookDeliveryQueueSubscription } from './queues';
import { reauthConnectionRoute, subscribeQueryRoute, unsubscribeQueryRoute } from './subscriberFanout';
import {
  defaultRoute,
  connectRoute,
  disconnectRoute,
  heartbeatRoute,
  voiceSendTranscriptRoute,
  voiceEndedRoute,
  cliToolRoute,
  keepCommandRequestRoute,
  keepCommandResponseRoute,
  jupyterCellOutputRoute,
  ccAgentRegisterRoute,
  ccAgentEventRoute,
  ccAgentDisconnectRoute,
} from './websocket';
import { dlqAlarmTopic } from './dlqAlarms';
import { websocketRouteLogGroup } from './websocketRouteLogGroup';
import {
  isMonitoredStage as _isMonitoredStage,
  QUESTS_NAMESPACE,
  QUEST_METRICS,
  VOICE_NAMESPACE,
  VOICE_METRICS,
} from '@bike4mind/infra';

const MONITORED_STAGES = ['production'] as const;
const isMonitoredStage = _isMonitoredStage($app.stage, MONITORED_STAGES, process.env.ENABLE_MONITORING);

// Retained: this topic was already orphaned before this PR -- no alarm ever pointed at it.
// Unlike the 36 deleted topics (which each had an alarm, just no subscriber), removing this
// declaration would destroy the deployed AWS resource without any alarm migration needed.
// Kept so Pulumi does not destroy a resource that may have out-of-band subscribers.
export const dataLakeStuckBatchesAlarm = isMonitoredStage
  ? new sst.aws.SnsTopic('DataLakeStuckBatchesAlarm')
  : undefined;

// --- MetricAlarm definitions (only created for monitored stages) ---

if (isMonitoredStage) {
  // dlqAlarmTopic is a conditional export from infra/dlqAlarms.ts, gated by that file's OWN copy
  // of the MONITORED_STAGES + ENABLE_MONITORING expression. The two agree today, but asserting
  // `dlqAlarmTopic!` across a file boundary on a value another module owns means a future
  // divergence between the two lists would surface as a bare TypeError at deploy-plan time - this
  // guard turns that into a readable error instead. Hoisted to the top of the block because every
  // alarm below may route here: it is the only topic in this file with a Slack subscriber.
  if (!dlqAlarmTopic) {
    throw new Error('alarm routing requires dlqAlarmTopic');
  }

  /**
   * Alarm: Agent Checkpoint Depth Warning
   *
   * Fires when an execution's agentContinuationQueue self-dispatch depth exceeds 25.
   * Depth 25 = ~6.25h of wall-clock time (25 x 15 min); any legitimate run should be
   * done well before this. Indicates a runaway agent loop or a stuck abort signal.
   * Hard limit at depth 50 (~12.5h) terminates the execution automatically; this alarm
   * fires at 25 so ops can investigate before the hard limit is reached.
   *
   * Metric emitted by: agentExecutor.ts → processExecution()
   * Namespace: Lumina5/AgentExecutor / CheckpointDepthWarning
   */
  new aws.cloudwatch.MetricAlarm('agentCheckpointDepthWarning', {
    name: `${$app.name}-${$app.stage}-agent-checkpoint-depth-warning`,
    alarmDescription: 'Agent execution self-dispatch depth exceeded warning threshold (25) — possible runaway loop',
    comparisonOperator: 'GreaterThanThreshold',
    evaluationPeriods: 1,
    metricName: 'CheckpointDepthWarning',
    namespace: 'Lumina5/AgentExecutor',
    period: 300, // 5 minutes
    statistic: 'Sum',
    threshold: 0, // Any occurrence is noteworthy
    treatMissingData: 'notBreaching',
    alarmActions: [dlqAlarmTopic.arn],
    tags: {
      Application: 'AgentExecutor',
      Severity: 'Warning',
    },
  });

  /**
   * Alarm: Agent Checkpoint Depth Exceeded (hard limit)
   *
   * Fires when an execution has been terminated by the hard checkpoint-depth ceiling (50).
   * Depth 50 = ~12.5h of wall-clock time; reaching this limit means the execution died
   * without completing — requires ops investigation to determine whether it was a
   * legitimate long-running run or a runaway loop.
   *
   * Metric emitted by: agentExecutor.ts → processExecution()
   * Namespace: Lumina5/AgentExecutor / CheckpointDepthExceeded
   */
  new aws.cloudwatch.MetricAlarm('agentCheckpointDepthExceeded', {
    name: `${$app.name}-${$app.stage}-agent-checkpoint-depth-exceeded`,
    alarmDescription:
      'Agent execution terminated by hard checkpoint-depth limit (50) — execution killed as possible runaway loop',
    comparisonOperator: 'GreaterThanThreshold',
    evaluationPeriods: 1,
    metricName: 'CheckpointDepthExceeded',
    namespace: 'Lumina5/AgentExecutor',
    period: 300, // 5 minutes
    statistic: 'Sum',
    threshold: 0, // Any occurrence means an execution was forcibly terminated
    treatMissingData: 'notBreaching',
    alarmActions: [dlqAlarmTopic.arn],
    tags: {
      Application: 'AgentExecutor',
      Severity: 'High',
    },
  });

  /**
   * Alarm: Ungranted Credit Purchases
   *
   * Fires when the daily reconciliation finds a succeeded Stripe credit purchase with no
   * purchase transaction, or a transaction whose balance increment never applied (see
   * UngrantedReason in the cron). A row whose owner was deleted after the grant is logged,
   * not counted. The Slack
   * post from the cron is best-effort; this alarm is the signal that cannot fail quietly. The metric is emitted once a day (0 when clean), so
   * the period is one day.
   *
   * Metric emitted by: apps/workers/src/cron/creditPurchaseReconciliation.ts
   * Namespace: Lumina5/CreditPurchases / UngrantedPurchases
   */
  new aws.cloudwatch.MetricAlarm('ungrantedCreditPurchases', {
    name: `${$app.name}-${$app.stage}-ungranted-credit-purchases`,
    alarmDescription: 'Stripe credit purchase succeeded but no credits were granted',
    comparisonOperator: 'GreaterThanThreshold',
    evaluationPeriods: 1,
    metricName: 'UngrantedPurchases',
    namespace: 'Lumina5/CreditPurchases',
    dimensions: { Stage: $app.stage },
    period: 86400, // matches the daily cron
    statistic: 'Maximum',
    threshold: 0,
    treatMissingData: 'notBreaching',
    alarmActions: [dlqAlarmTopic.arn],
    tags: {
      Application: 'CreditPurchases',
      Severity: 'High',
    },
  });

  /**
   * Alarm: Billing Event Ingest Failures
   *
   * Fires when billing and account events (purchase, payment_failed, subscription_ended, ...)
   * repeatedly fail to reach Overwatch's ingest endpoint: a network failure, timeout, 5xx, 408 or
   * 429 that outlasted the emitter's retries, or a 4xx or redirect, which means a bad key or
   * OVERWATCH_INGEST_URL. Each such event is sent to overwatchAnalyticsEmitDLQ for replay rather
   * than dropped, but revenue and churn reporting stays short until someone replays it. Three in an
   * hour, not one, so a single ingest blip stays quiet; a dead-letter that also failed is
   * billingEventIngestLost below.
   *
   * Metric emitted by: packages/server-utils/src/analytics/emitActiveEvent.ts (INGEST_FAILURE_METRIC)
   * Namespace: Lumina5/Analytics / IngestEmitFailed
   */
  new aws.cloudwatch.MetricAlarm('billingEventIngestFailures', {
    name: `${$app.name}-${$app.stage}-billing-event-ingest-failures`,
    alarmDescription:
      'Billing events are failing to reach Overwatch ingest after retries; they are dead-lettered to overwatchAnalyticsEmitDLQ for replay',
    comparisonOperator: 'GreaterThanOrEqualToThreshold',
    evaluationPeriods: 1,
    metricName: 'IngestEmitFailed',
    namespace: 'Lumina5/Analytics',
    dimensions: { Stage: $app.stage },
    period: 3600, // 1 hour
    statistic: 'Sum',
    threshold: 3,
    treatMissingData: 'notBreaching',
    alarmActions: [dlqAlarmTopic.arn],
    okActions: [dlqAlarmTopic.arn],
    tags: {
      Application: 'Analytics',
      Severity: 'Medium',
    },
  });

  /**
   * Alarm: Billing Event Ingest Lost
   *
   * Fires when a billing event failed ingest and could not be dead-lettered either (no queue URL
   * resolvable in that Lambda, or the SQS send failed). That event is gone for good, so one is
   * enough to page.
   *
   * Metric emitted by: packages/server-utils/src/analytics/emitActiveEvent.ts (INGEST_LOST_METRIC)
   * Namespace: Lumina5/Analytics / IngestEmitLost
   */
  new aws.cloudwatch.MetricAlarm('billingEventIngestLost', {
    name: `${$app.name}-${$app.stage}-billing-event-ingest-lost`,
    alarmDescription: 'Billing events failed Overwatch ingest and could not be dead-lettered; they are dropped',
    comparisonOperator: 'GreaterThanOrEqualToThreshold',
    evaluationPeriods: 1,
    metricName: 'IngestEmitLost',
    namespace: 'Lumina5/Analytics',
    dimensions: { Stage: $app.stage },
    period: 300, // 5 minutes
    statistic: 'Sum',
    threshold: 1,
    treatMissingData: 'notBreaching',
    alarmActions: [dlqAlarmTopic.arn],
    okActions: [dlqAlarmTopic.arn],
    tags: {
      Application: 'Analytics',
      Severity: 'High',
    },
  });

  /**
   * Alarm: High Failure Count
   *
   * Triggers when more than 2 failures occur in a 5-minute period.
   * This indicates systematic issues with modal generation that require immediate attention.
   */
  new aws.cloudwatch.MetricAlarm('whatsNewHighFailures', {
    name: `${$app.name}-${$app.stage}-whats-new-high-failures`,
    alarmDescription: "What's New modal generation has multiple failures",
    comparisonOperator: 'GreaterThanThreshold',
    evaluationPeriods: 1,
    metricName: 'Failure',
    namespace: 'Lumina5/ModalGeneration',
    period: 300, // 5 minutes
    statistic: 'Sum',
    threshold: 2, // More than 2 failures
    treatMissingData: 'notBreaching',
    alarmActions: [dlqAlarmTopic.arn],
    tags: {
      Application: 'WhatsNewGeneration',
      Severity: 'High',
    },
  });

  /**
   * Alarm: Processing Duration Exceeded
   *
   * Triggers when processing takes longer than 2 minutes.
   * Long durations indicate LLM performance issues or timeout problems.
   */
  new aws.cloudwatch.MetricAlarm('whatsNewLongDuration', {
    name: `${$app.name}-${$app.stage}-whats-new-long-duration`,
    alarmDescription: "What's New modal generation exceeds 2 minutes",
    comparisonOperator: 'GreaterThanThreshold',
    evaluationPeriods: 1,
    metricName: 'Duration',
    namespace: 'Lumina5/ModalGeneration',
    period: 300, // 5 minutes
    statistic: 'Average',
    threshold: 120000, // 2 minutes in milliseconds
    treatMissingData: 'notBreaching',
    alarmActions: [dlqAlarmTopic.arn],
    tags: {
      Application: 'WhatsNewGeneration',
      Severity: 'Medium',
    },
  });

  /**
   * Alarm: High Cost Per Generation
   *
   * Triggers when estimated cost per generation exceeds $0.05.
   * Helps prevent unexpected LLM cost overruns.
   */
  new aws.cloudwatch.MetricAlarm('whatsNewHighCost', {
    name: `${$app.name}-${$app.stage}-whats-new-high-cost`,
    alarmDescription: "What's New modal generation cost exceeds $0.05",
    comparisonOperator: 'GreaterThanThreshold',
    evaluationPeriods: 1,
    metricName: 'EstimatedCost',
    namespace: 'Lumina5/ModalGeneration',
    period: 300, // 5 minutes
    statistic: 'Maximum',
    threshold: 0.05, // $0.05
    treatMissingData: 'notBreaching',
    alarmActions: [dlqAlarmTopic.arn],
    tags: {
      Application: 'WhatsNewGeneration',
      Severity: 'Medium',
    },
  });

  /**
   * Alarm: Lambda Function Errors
   *
   * Monitors the Lambda function itself for execution errors.
   * Complements the application-level failure metric.
   */
  // Undefined on a preview, which never runs this consumer (infra/previewQueueConsumers.ts).
  if (whatsNewGenerationQueueSubscription) {
    new aws.cloudwatch.MetricAlarm('whatsNewLambdaErrors', {
      name: `${$app.name}-${$app.stage}-whats-new-lambda-errors`,
      alarmDescription: "What's New Lambda (release notes and highlights) has errors",
      comparisonOperator: 'GreaterThanThreshold',
      evaluationPeriods: 1,
      metricName: 'Errors',
      namespace: 'AWS/Lambda',
      period: 300,
      statistic: 'Sum',
      threshold: 0,
      treatMissingData: 'notBreaching',
      dimensions: {
        FunctionName: whatsNewGenerationQueueSubscription.nodes.function.name,
      },
      alarmActions: [dlqAlarmTopic.arn],
      tags: {
        Application: 'WhatsNewGeneration',
        Severity: 'High',
      },
    });
  }

  /**
   * Alarm: Anthropic API Rate Limit Errors
   *
   * Triggers when rate limit errors exceed threshold after SDK retries are exhausted.
   * This indicates the Anthropic API concurrent connection limit is being hit,
   * requiring investigation or rate limit increase from Anthropic.
   */
  new aws.cloudwatch.MetricAlarm('anthropicRateLimitErrors', {
    name: `${$app.name}-${$app.stage}-anthropic-rate-limit-errors`,
    alarmDescription: 'Anthropic API rate limit errors detected (after SDK retries exhausted)',
    comparisonOperator: 'GreaterThanThreshold',
    evaluationPeriods: 1,
    metricName: 'RateLimitError',
    namespace: 'Lumina5/AnthropicAPI',
    period: 300, // 5 minutes
    statistic: 'Sum',
    threshold: 5, // Alert on more than 5 rate limit errors in 5 minutes
    treatMissingData: 'notBreaching',
    dimensions: {
      Stage: $app.stage,
    },
    alarmActions: [dlqAlarmTopic.arn],
    tags: {
      Application: 'AnthropicAPI',
      Severity: 'High',
    },
  });

  /**
   * Alarm: LLM Stream Idle Timeouts
   *
   * Our own stream idle watchdog cut a provider stream. Since the keepalive ceiling follows
   * max_tokens, a steady count here means live generations are still being killed, and each one is
   * billed by the provider and then retried or sent to a fallback model.
   * Metric emitted by: b4m-core/llm-adapters/src/anthropicBackend.ts -> emitIdleTimeoutMetric. Reads
   * its `{ Stage }`-only datum, which sums every model.
   */
  new aws.cloudwatch.MetricAlarm('streamIdleTimeouts', {
    name: `${$app.name}-${$app.stage}-stream-idle-timeouts`,
    alarmDescription:
      'LLM streams are being cut by our own idle watchdog. Each cut attempt is billed by the provider and then retried or sent to a fallback model. See the ChatCompletion logs for "Stream idle timeout"; keepalive: true means the model was still generating.',
    comparisonOperator: 'GreaterThanOrEqualToThreshold',
    evaluationPeriods: 1,
    metricName: 'StreamIdleTimeoutTriggered',
    namespace: 'Lumina5/LLMStreaming',
    period: 3600, // 1 hour
    statistic: 'Sum',
    threshold: 10,
    treatMissingData: 'notBreaching',
    dimensions: {
      Stage: $app.stage,
    },
    alarmActions: [dlqAlarmTopic.arn],
    tags: {
      Application: 'LLMStreaming',
      Severity: 'High',
    },
  });

  /**
   * Alarm: High Webhook Delivery Failure Rate
   *
   * Triggers when more than 10 failures occur in a 5-minute period.
   * Indicates systematic issues with delivery endpoints or subscriber health.
   */
  new aws.cloudwatch.MetricAlarm('webhookDeliveryHighFailures', {
    name: `${$app.name}-${$app.stage}-webhook-delivery-high-failures`,
    alarmDescription: 'Webhook delivery failure rate exceeds threshold',
    comparisonOperator: 'GreaterThanThreshold',
    evaluationPeriods: 1,
    metricName: 'DeliveryFailed',
    namespace: 'Lumina5/WebhookDelivery',
    period: 300, // 5 minutes
    statistic: 'Sum',
    threshold: 10, // More than 10 failures in 5 min
    treatMissingData: 'notBreaching',
    alarmActions: [dlqAlarmTopic.arn],
    tags: {
      Application: 'WebhookDelivery',
      Severity: 'High',
    },
  });

  /**
   * Alarm: Webhook Delivery High Latency
   *
   * Triggers when P95 delivery latency exceeds 30 seconds.
   * Indicates slow subscriber endpoints or network issues.
   */
  new aws.cloudwatch.MetricAlarm('webhookDeliveryHighLatency', {
    name: `${$app.name}-${$app.stage}-webhook-delivery-high-latency`,
    alarmDescription: 'Webhook delivery P95 latency exceeds 30 seconds',
    comparisonOperator: 'GreaterThanThreshold',
    evaluationPeriods: 1,
    metricName: 'DeliveryLatency',
    namespace: 'Lumina5/WebhookDelivery',
    period: 300, // 5 minutes
    extendedStatistic: 'p95',
    threshold: 30000, // 30 seconds in milliseconds
    treatMissingData: 'notBreaching',
    alarmActions: [dlqAlarmTopic.arn],
    tags: {
      Application: 'WebhookDelivery',
      Severity: 'Medium',
    },
  });

  /**
   * Alarm: Webhook Delivery Lambda Errors
   *
   * Monitors the Lambda function itself for execution errors.
   * Complements the application-level failure metric.
   */
  // Undefined on a preview, which never runs this consumer (infra/previewQueueConsumers.ts).
  if (webhookDeliveryQueueSubscription) {
    new aws.cloudwatch.MetricAlarm('webhookDeliveryLambdaErrors', {
      name: `${$app.name}-${$app.stage}-webhook-delivery-lambda-errors`,
      alarmDescription: 'Webhook delivery Lambda has errors',
      comparisonOperator: 'GreaterThanThreshold',
      evaluationPeriods: 1,
      metricName: 'Errors',
      namespace: 'AWS/Lambda',
      period: 300, // 5 minutes
      statistic: 'Sum',
      threshold: 0, // Alert on any error
      treatMissingData: 'notBreaching',
      dimensions: {
        FunctionName: webhookDeliveryQueueSubscription.nodes.function.name,
      },
      alarmActions: [dlqAlarmTopic.arn],
      tags: {
        Application: 'WebhookDelivery',
        Severity: 'High',
      },
    });
  }

  /**
   * Alarm: Integration Rate Limit Near Threshold
   *
   * Triggers when any integration's rate limit usage exceeds 80%.
   * Indicates approaching limits and potential service degradation.
   */
  new aws.cloudwatch.MetricAlarm('rateLimitWarning', {
    name: `${$app.name}-${$app.stage}-rate-limit-warning`,
    alarmDescription: 'Integration API rate limit usage exceeds 80%',
    comparisonOperator: 'GreaterThanThreshold',
    evaluationPeriods: 1,
    metricName: 'NearLimit',
    namespace: 'Lumina5/RateLimits',
    period: 300, // 5 minutes
    statistic: 'Sum',
    threshold: 0, // Alert on any near-limit event
    treatMissingData: 'notBreaching',
    alarmActions: [dlqAlarmTopic.arn],
    tags: {
      Application: 'IntegrationRateLimits',
      Severity: 'Medium',
    },
  });

  /**
   * Alarm: Integration Rate Limit Hit (429 Responses)
   *
   * Triggers when any integration receives 429 Too Many Requests responses.
   * Indicates the rate limit has been exceeded and requests are being throttled.
   */
  new aws.cloudwatch.MetricAlarm('rateLimitHit', {
    name: `${$app.name}-${$app.stage}-rate-limit-hit`,
    alarmDescription: 'Integration API rate limit exceeded (429 responses detected)',
    comparisonOperator: 'GreaterThanThreshold',
    evaluationPeriods: 1,
    metricName: 'Throttled',
    namespace: 'Lumina5/RateLimits',
    period: 300, // 5 minutes
    statistic: 'Sum',
    threshold: 0, // Alert on any throttle event
    treatMissingData: 'notBreaching',
    alarmActions: [dlqAlarmTopic.arn],
    tags: {
      Application: 'IntegrationRateLimits',
      Severity: 'High',
    },
  });

  /**
   * Per-Integration Consecutive Failure Alarms
   *
   * Triggers when 3+ failures occur in a 15-minute window (3 probe cycles).
   * Indicates a sustained outage for a specific integration requiring investigation.
   */
  new aws.cloudwatch.MetricAlarm('integrationHealthSlackFailures', {
    name: `${$app.name}-${$app.stage}-integration-health-slack-failures`,
    alarmDescription: 'Slack integration health probe has 3+ consecutive failures',
    comparisonOperator: 'GreaterThanOrEqualToThreshold',
    evaluationPeriods: 1,
    metricName: 'Failure',
    namespace: 'Lumina5/IntegrationHealth',
    period: 900, // 15 minutes (3 probe cycles at 5-min intervals)
    statistic: 'Sum',
    threshold: 3,
    treatMissingData: 'notBreaching',
    dimensions: { Integration: 'slack' },
    alarmActions: [dlqAlarmTopic.arn],
    tags: {
      Application: 'IntegrationHealth',
      Severity: 'High',
    },
  });

  new aws.cloudwatch.MetricAlarm('integrationHealthGithubFailures', {
    name: `${$app.name}-${$app.stage}-integration-health-github-failures`,
    alarmDescription: 'GitHub integration health probe has 3+ consecutive failures',
    comparisonOperator: 'GreaterThanOrEqualToThreshold',
    evaluationPeriods: 1,
    metricName: 'Failure',
    namespace: 'Lumina5/IntegrationHealth',
    period: 900,
    statistic: 'Sum',
    threshold: 3,
    treatMissingData: 'notBreaching',
    dimensions: { Integration: 'github' },
    alarmActions: [dlqAlarmTopic.arn],
    tags: {
      Application: 'IntegrationHealth',
      Severity: 'High',
    },
  });

  new aws.cloudwatch.MetricAlarm('integrationHealthJiraFailures', {
    name: `${$app.name}-${$app.stage}-integration-health-jira-failures`,
    alarmDescription: 'Jira integration health probe has 3+ consecutive failures',
    comparisonOperator: 'GreaterThanOrEqualToThreshold',
    evaluationPeriods: 1,
    metricName: 'Failure',
    namespace: 'Lumina5/IntegrationHealth',
    period: 900,
    statistic: 'Sum',
    threshold: 3,
    treatMissingData: 'notBreaching',
    dimensions: { Integration: 'jira' },
    alarmActions: [dlqAlarmTopic.arn],
    tags: {
      Application: 'IntegrationHealth',
      Severity: 'High',
    },
  });

  new aws.cloudwatch.MetricAlarm('integrationHealthConfluenceFailures', {
    name: `${$app.name}-${$app.stage}-integration-health-confluence-failures`,
    alarmDescription: 'Confluence integration health probe has 3+ consecutive failures',
    comparisonOperator: 'GreaterThanOrEqualToThreshold',
    evaluationPeriods: 1,
    metricName: 'Failure',
    namespace: 'Lumina5/IntegrationHealth',
    period: 900,
    statistic: 'Sum',
    threshold: 3,
    treatMissingData: 'notBreaching',
    dimensions: { Integration: 'confluence' },
    alarmActions: [dlqAlarmTopic.arn],
    tags: {
      Application: 'IntegrationHealth',
      Severity: 'High',
    },
  });

  /**
   * Alarm: Integration Health High Latency
   *
   * Triggers when P95 latency across all integrations exceeds 5 seconds in 2 of 3 periods.
   * Indicates network degradation or slow API responses requiring investigation.
   * Each period holds one probe cycle (~4 samples), so P95 is effectively the slowest probe; 2-of-3
   * keeps a single slow call from paging. Probes that time out publish no Latency (see
   * publishMetrics in packages/server-utils/src/services/integrationHealthService.ts) and are
   * reported by the per-integration failure alarms instead.
   */
  new aws.cloudwatch.MetricAlarm('integrationHealthHighLatency', {
    name: `${$app.name}-${$app.stage}-integration-health-high-latency`,
    alarmDescription: 'Integration health probe P95 latency exceeds 5 seconds in 2 of 3 periods',
    comparisonOperator: 'GreaterThanThreshold',
    evaluationPeriods: 3,
    datapointsToAlarm: 2,
    metricName: 'Latency',
    namespace: 'Lumina5/IntegrationHealth',
    period: 300, // 5 minutes
    extendedStatistic: 'p95',
    threshold: 5000, // 5 seconds in milliseconds
    treatMissingData: 'notBreaching',
    alarmActions: [dlqAlarmTopic.arn],
    tags: {
      Application: 'IntegrationHealth',
      Severity: 'Medium',
    },
  });

  /**
   * Alarm: All Integrations Down
   *
   * Triggers when zero successful probes are recorded in a 15-minute window.
   * Indicates a systemic issue (network outage, Lambda failure, DB connectivity)
   * rather than a single integration problem.
   */
  new aws.cloudwatch.MetricAlarm('integrationHealthAllDown', {
    name: `${$app.name}-${$app.stage}-integration-health-all-down`,
    alarmDescription: 'All integration health probes failing - possible systemic issue',
    comparisonOperator: 'LessThanThreshold',
    evaluationPeriods: 1,
    metricName: 'Success',
    namespace: 'Lumina5/IntegrationHealth',
    period: 900, // 15 minutes (3 probe cycles)
    statistic: 'Sum',
    threshold: 1, // Less than 1 success = zero successes
    treatMissingData: 'notBreaching',
    alarmActions: [dlqAlarmTopic.arn],
    tags: {
      Application: 'IntegrationHealth',
      Severity: 'Critical',
    },
  });

  /**
   * Alarm: Circuit Breaker Opened
   *
   * Triggers when any in-memory circuit breaker transitions to OPEN state.
   * Indicates real-time detection of an integration outage (5 failures in 2 min),
   * complementing the slower DB-backed probe system.
   */
  new aws.cloudwatch.MetricAlarm('circuitBreakerOpen', {
    name: `${$app.name}-${$app.stage}-circuit-breaker-open`,
    alarmDescription: 'In-memory circuit breaker opened for an integration - real-time outage detection',
    comparisonOperator: 'GreaterThanThreshold',
    evaluationPeriods: 1,
    metricName: 'CircuitOpen',
    namespace: 'Lumina5/CircuitBreaker',
    period: 300, // 5 minutes
    statistic: 'Maximum',
    threshold: 0, // Alert when any integration's breaker opens (value = 1)
    treatMissingData: 'notBreaching',
    alarmActions: [dlqAlarmTopic.arn],
    tags: {
      Application: 'CircuitBreaker',
      Severity: 'High',
    },
  });

  /**
   * Alarm: Agent in-flight steps persist failures (P2)
   *
   * The `streamStep` listener in agentExecutor.ts persists `checkpoint.steps`
   * per agent emission so a mid-iteration refresh replays correctly (see #8771).
   * Writes are fire-and-forget — a single failure is benign (the boundary
   * `updateCheckpoint` at iteration end still covers correctness), but a sustained
   * failure pattern means users see the pre-fix blank-replay behavior again on
   * refresh during long tool calls. Threshold > 10 in 5 min flags MongoDB
   * degradation specifically affecting this code path. Notify, do not page.
   */
  new aws.cloudwatch.MetricAlarm('agentInflightStepsPersistFailed', {
    name: `${$app.name}-${$app.stage}-agent-inflight-steps-persist-failed`,
    alarmDescription:
      'Agent in-flight checkpoint.steps writes failing repeatedly — mid-iteration refresh replay may be degraded',
    comparisonOperator: 'GreaterThanThreshold',
    evaluationPeriods: 1,
    metricName: 'InflightStepsPersistFailed',
    namespace: 'Lumina5/AgentExecutor',
    period: 300, // 5 minutes
    statistic: 'Sum',
    threshold: 10,
    treatMissingData: 'notBreaching',
    alarmActions: [dlqAlarmTopic.arn],
    tags: {
      Application: 'AgentExecutor',
      Severity: 'Medium',
    },
  });

  /**
   * Alarm: WebSocket Route Out-Of-Memory (#8655)
   *
   * Lambda OOM/SIGKILL events surface only in logs (no native CloudWatch metric) and often during
   * INIT with no application output — exactly the failure mode that hit agent_execute at 256 MB.
   * Every WebSocket route defined in websocket.ts and subscriberFanout.ts gets a log-metric filter on
   * the OOM signatures so a future regression (memory drop, dependency bloat) pages loudly instead
   * of degrading silently. Each route publishes to its OWN metric name and gets its own alarm
   * (sharing one SNS topic), so a firing alarm names the culprit route directly.
   *
   * NOTE: we deliberately do NOT use a single metric dimensioned by route. CloudWatch only allows
   * metric-filter dimensions whose values are extracted from named tokens in the filter pattern;
   * our pattern is an unstructured term match (no captures), so AWS rejects dimensions on it with
   * "The specified filter pattern does not support dimensions". Distinct metric names per route give
   * the same per-route attribution while remaining a valid PutMetricFilter call.
   */
  const oomLogGroupName = (route: typeof subscribeQueryRoute) =>
    websocketRouteLogGroup(route, 'WebSocket route').apply(logGroup => logGroup.name);

  for (const { key, metricName, route } of [
    { key: 'subscribe-query', metricName: 'SubscribeQueryOutOfMemory', route: subscribeQueryRoute },
    { key: 'unsubscribe-query', metricName: 'UnsubscribeQueryOutOfMemory', route: unsubscribeQueryRoute },
    { key: 'reauth-connection', metricName: 'ReauthConnectionOutOfMemory', route: reauthConnectionRoute },
    { key: 'ws-default', metricName: 'DefaultRouteOutOfMemory', route: defaultRoute },
    { key: 'ws-connect', metricName: 'ConnectRouteOutOfMemory', route: connectRoute },
    { key: 'ws-disconnect', metricName: 'DisconnectRouteOutOfMemory', route: disconnectRoute },
    { key: 'heartbeat', metricName: 'HeartbeatRouteOutOfMemory', route: heartbeatRoute },
    { key: 'voice-send-transcript', metricName: 'VoiceSendTranscriptOutOfMemory', route: voiceSendTranscriptRoute },
    { key: 'voice-ended', metricName: 'VoiceEndedOutOfMemory', route: voiceEndedRoute },
    { key: 'cli-tool', metricName: 'CliToolOutOfMemory', route: cliToolRoute },
    { key: 'keep-command-request', metricName: 'KeepCommandRequestOutOfMemory', route: keepCommandRequestRoute },
    { key: 'keep-command-response', metricName: 'KeepCommandResponseOutOfMemory', route: keepCommandResponseRoute },
    { key: 'jupyter-cell-output', metricName: 'JupyterCellOutputOutOfMemory', route: jupyterCellOutputRoute },
    { key: 'cc-agent-register', metricName: 'CcAgentRegisterOutOfMemory', route: ccAgentRegisterRoute },
    { key: 'cc-agent-event', metricName: 'CcAgentEventOutOfMemory', route: ccAgentEventRoute },
    { key: 'cc-agent-disconnect', metricName: 'CcAgentDisconnectOutOfMemory', route: ccAgentDisconnectRoute },
  ]) {
    new aws.cloudwatch.LogMetricFilter(`websocketRouteOomFilter-${key}`, {
      name: `${$app.name}-${$app.stage}-${key}-oom`,
      logGroupName: oomLogGroupName(route),
      // `?` prefixes OR the terms. Covers the managed-runtime OOM report, a SIGKILL from the
      // memory cgroup, and V8 heap exhaustion thrown before the runtime reports.
      pattern: '?"Runtime.OutOfMemory" ?"signal: killed" ?"JavaScript heap out of memory"',
      metricTransformation: {
        name: metricName,
        namespace: 'Lumina5/WebSocketRoutes',
        value: '1',
        unit: 'Count',
      },
    });

    new aws.cloudwatch.MetricAlarm(`websocketRouteOom-${key}`, {
      name: `${$app.name}-${$app.stage}-${key}-oom`,
      alarmDescription: `WebSocket ${key} route Lambda hit OOM or was killed — investigate and bump memory`,
      comparisonOperator: 'GreaterThanThreshold',
      evaluationPeriods: 1,
      metricName,
      namespace: 'Lumina5/WebSocketRoutes',
      period: 300, // 5 minutes
      statistic: 'Sum',
      threshold: 0, // Alert on any OOM/kill event
      treatMissingData: 'notBreaching',
      alarmActions: [dlqAlarmTopic.arn],
      tags: {
        Application: 'WebSocketRoutes',
        Severity: 'High',
      },
    });
  }

  /**
   * Alarm: Large UNCOMPRESSED API Response
   *
   * Fires when an API route ships a >= 5MB body that was NOT gzipped (client sent no gzip in
   * Accept-Encoding, or DISABLE_RESPONSE_GZIP is set). Emitted by sendMaybeGzip -
   * apps/client/server/utils/sendMaybeGzip.ts. That is the only remaining case that can hit
   * Lambda's hard ~6MB synchronous-invocation response limit and fail as a bare 502 with nothing
   * logged at the application level; a gzipped body of the same size ships at ~10% of it.
   *
   * Deliberately NOT alarming on the companion LargeApiResponseBytes metric: that one fires on
   * every large response including the compressed (safe) ones, which on this route is routine.
   * It stays as a dimensioned diagnostic for tracking uncompressed growth over time.
   *
   * Maximum, not Sum: the metric value is a byte count, so Maximum puts the actual size of the
   * largest offending response in the notification instead of a meaningless total.
   */
  new aws.cloudwatch.MetricAlarm('largeUncompressedApiResponse', {
    name: `${$app.name}-${$app.stage}-large-uncompressed-api-response`,
    alarmDescription: 'An uncompressed API response body is approaching the Lambda 6MB response-size limit (>= 5MB)',
    comparisonOperator: 'GreaterThanThreshold',
    evaluationPeriods: 1,
    metricName: 'LargeUncompressedApiResponseBytes',
    namespace: 'Lumina5/ApiResponse',
    period: 300, // 5 minutes
    statistic: 'Maximum',
    threshold: 0, // Alert on any occurrence
    treatMissingData: 'notBreaching',
    alarmActions: [dlqAlarmTopic.arn],
    tags: {
      Application: 'ApiResponse',
      Severity: 'Medium',
    },
  });

  /**
   * The dimension set apps/workers/src/modelDiscovery/metrics.ts stamps on every datum.
   * CloudWatch keys a custom metric by namespace + name + the exact dimension
   * set and never rolls up, so an alarm that omits these watches an empty
   * series and sits in INSUFFICIENT_DATA forever. Host is the hosted lambda's
   * label; a self-host worker publishes nothing to this account.
   * MUST STAY IN SYNC with discoveryDimensions() in that file.
   */
  const modelDiscoveryDimensions = { Stage: $app.stage, Host: 'hosted' };

  /**
   * Alarm: Model Discovery consecutive run failures
   *
   * Three failed runs in a row. The period is the 6-hour cadence, so three
   * evaluation periods is three scheduled runs; a period with no run at all
   * does not breach, which keeps a disabled or preview stage quiet.
   *
   * Metric emitted by: apps/workers/src/modelDiscovery/metrics.ts
   * Namespace: Lumina5/ModelDiscovery / RunFailures
   */
  new aws.cloudwatch.MetricAlarm('modelDiscoveryRunFailures', {
    name: `${$app.name}-${$app.stage}-model-discovery-run-failures`,
    alarmDescription: 'Model discovery has failed 3 consecutive runs - the catalog is going stale',
    comparisonOperator: 'GreaterThanThreshold',
    evaluationPeriods: 3,
    metricName: 'RunFailures',
    namespace: 'Lumina5/ModelDiscovery',
    period: 21600, // 6 hours, the run cadence
    statistic: 'Sum',
    threshold: 0,
    treatMissingData: 'notBreaching',
    dimensions: modelDiscoveryDimensions,
    alarmActions: [dlqAlarmTopic.arn],
    tags: {
      Application: 'ModelDiscovery',
      Severity: 'High',
    },
  });

  /**
   * Alarm: disposable email domain list refresh failing two days running
   *
   * A failing source keeps its previous entries, so one bad day is tolerable; two means the
   * signup gate is reading lists that are going stale.
   *
   * Metric emitted by: apps/workers/src/cron/disposableDomainRefresh.ts
   * Namespace: Lumina5/DisposableDomains / SourceFailures
   * MUST STAY IN SYNC with that handler's namespace, metric name and dimensions.
   */
  if (disposableDomainRefreshCron) {
    new aws.cloudwatch.MetricAlarm('disposableDomainRefreshFailures', {
      name: `${$app.name}-${$app.stage}-disposable-domain-refresh-failures`,
      alarmDescription: 'Disposable email domain list refresh failed on two consecutive days',
      comparisonOperator: 'GreaterThanThreshold',
      evaluationPeriods: 2,
      metricName: 'SourceFailures',
      namespace: 'Lumina5/DisposableDomains',
      period: 86400, // 1 day, the run cadence
      statistic: 'Sum',
      threshold: 0,
      treatMissingData: 'notBreaching',
      dimensions: { Stage: $app.stage },
      alarmActions: [dlqAlarmTopic.arn],
      tags: {
        Application: 'SignupProtection',
        Severity: 'Medium',
      },
    });

    // A timeout, OOM or init crash never reaches the handler's emit, so SourceFailures stays silent.
    new aws.cloudwatch.MetricAlarm('disposableDomainRefreshLambdaErrors', {
      name: `${$app.name}-${$app.stage}-disposable-domain-refresh-lambda-errors`,
      alarmDescription: 'Disposable email domain list refresh Lambda errored on two consecutive days',
      comparisonOperator: 'GreaterThanThreshold',
      evaluationPeriods: 2,
      metricName: 'Errors',
      namespace: 'AWS/Lambda',
      period: 86400, // 1 day, the run cadence
      statistic: 'Sum',
      threshold: 0,
      treatMissingData: 'notBreaching',
      dimensions: { FunctionName: disposableDomainRefreshCron.nodes.function.name },
      alarmActions: [dlqAlarmTopic.arn],
      tags: {
        Application: 'SignupProtection',
        Severity: 'Medium',
      },
    });
  }

  /**
   * Alarm: Tor exit list refresh failing three hours running
   *
   * The stored list answers for 24 hours, so this leaves most of a day to fix the refresh before the
   * signup checks stop using it. Minimum, not Sum: one good retry within the hour clears that hour.
   * A crash before the emit reaches the job's DLQ alarm instead.
   *
   * Metric emitted by: apps/workers/src/cron/torExitRefresh.ts
   * MUST STAY IN SYNC with that handler's namespace, metric name and dimensions.
   */
  if (torExitRefresh) {
    new aws.cloudwatch.MetricAlarm('torExitRefreshFailures', {
      name: `${$app.name}-${$app.stage}-tor-exit-refresh-failures`,
      alarmDescription: 'Tor exit list refresh failed for three consecutive hours',
      comparisonOperator: 'GreaterThanThreshold',
      evaluationPeriods: 3,
      metricName: 'RefreshFailures',
      namespace: 'Lumina5/TorExitList',
      period: 3600, // 1 hour, the run cadence
      statistic: 'Minimum',
      threshold: 0,
      treatMissingData: 'notBreaching',
      dimensions: { Stage: $app.stage },
      alarmActions: [dlqAlarmTopic.arn],
      tags: {
        Application: 'SignupProtection',
        Severity: 'Medium',
      },
    });
  }

  // Metric source: apps/workers/src/cron/signupDomainHoldTriage.ts throws when any hold fails to
  // confirm. Three failing runs in a row (30 minutes) means the rule has stopped working the queue.
  if (signupDomainHoldTriageCron) {
    new aws.cloudwatch.MetricAlarm('signupDomainHoldTriageLambdaErrors', {
      name: `${$app.name}-${$app.stage}-signup-domain-hold-triage-lambda-errors`,
      alarmDescription: 'Signup domain hold triage Lambda errored on three consecutive runs',
      comparisonOperator: 'GreaterThanThreshold',
      evaluationPeriods: 3,
      metricName: 'Errors',
      namespace: 'AWS/Lambda',
      period: 600, // 10 minutes, the run cadence
      statistic: 'Sum',
      threshold: 0,
      treatMissingData: 'notBreaching',
      dimensions: { FunctionName: signupDomainHoldTriageCron.nodes.function.name },
      alarmActions: [dlqAlarmTopic.arn],
      tags: {
        Application: 'SignupProtection',
        Severity: 'Medium',
      },
    });
  }

  /**
   * Alarm: Model Discovery no successful run (dead-man's switch)
   *
   * An independent check reads the last completed hosted 'ok' run every 15
   * minutes. Partial runs do not refresh it. An independent schedule is needed
   * because CloudWatch can reuse older healthy data beyond a missing 24h
   * window when the watched discovery cron stops.
   *
   * Metric emitted by: apps/workers/src/cron/modelDiscoveryStaleness.ts
   * Namespace: Lumina5/ModelDiscovery / NoSuccessfulRun
   */
  if (modelDiscoveryCronEnabled) {
    new aws.cloudwatch.MetricAlarm('modelDiscoveryNoSuccessfulRun', {
      name: `${$app.name}-${$app.stage}-model-discovery-no-successful-run`,
      alarmDescription: 'No completed successful hosted model discovery run in 24h',
      comparisonOperator: 'GreaterThanThreshold',
      evaluationPeriods: 1,
      metricName: 'NoSuccessfulRun',
      namespace: 'Lumina5/ModelDiscovery',
      period: 1800, // Two independent checks per period; any stale check breaches.
      statistic: 'Maximum',
      threshold: 0,
      treatMissingData: 'breaching',
      dimensions: modelDiscoveryDimensions,
      alarmActions: [dlqAlarmTopic.arn],
      tags: {
        Application: 'ModelDiscovery',
        Severity: 'High',
      },
    });

    new aws.cloudwatch.MetricAlarm('unavailableModelReferences', {
      name: `${$app.name}-${$app.stage}-unavailable-model-references`,
      alarmDescription:
        'Model pins are unavailable; model-reference-audit logs name the model, configuration path and cause. See admin model-deprecation-status for the report.',
      comparisonOperator: 'GreaterThanThreshold',
      evaluationPeriods: 2,
      datapointsToAlarm: 2,
      metricName: 'UnavailableModelReferences',
      namespace: 'Lumina5/ModelDiscovery',
      period: 1800,
      statistic: 'Maximum',
      threshold: 0,
      treatMissingData: 'breaching',
      dimensions: modelDiscoveryDimensions,
      alarmActions: [dlqAlarmTopic.arn],
      tags: { Application: 'ModelDiscovery', Severity: 'High' },
    });

    for (const metricName of ['ModelsDeprecated', 'LifecycleDateChanges'] as const) {
      new aws.cloudwatch.MetricAlarm(`modelDiscovery-${metricName}`, {
        name: `${$app.name}-${$app.stage}-model-discovery-${metricName}`,
        alarmDescription: `Model discovery reports ${metricName}; review the model lifecycle operator queue and discovery logs`,
        comparisonOperator: 'GreaterThanThreshold',
        evaluationPeriods: 1,
        metricName,
        namespace: 'Lumina5/ModelDiscovery',
        period: 21600,
        statistic: 'Maximum',
        threshold: 0,
        treatMissingData: 'notBreaching',
        dimensions: modelDiscoveryDimensions,
        alarmActions: [dlqAlarmTopic.arn],
        tags: { Application: 'ModelDiscovery', Severity: 'Medium' },
      });
    }

    new aws.cloudwatch.MetricAlarm('modelDiscoveryStalenessCheckErrors', {
      name: `${$app.name}-${$app.stage}-model-discovery-staleness-check-errors`,
      alarmDescription: 'Model discovery staleness check failed; watchdog data may be unavailable',
      comparisonOperator: 'GreaterThanThreshold',
      evaluationPeriods: 1,
      metricName: 'Errors',
      namespace: 'AWS/Lambda',
      period: 300,
      statistic: 'Sum',
      threshold: 0,
      treatMissingData: 'notBreaching',
      dimensions: {
        FunctionName: modelDiscoveryStalenessFunction.name,
      },
      alarmActions: [dlqAlarmTopic.arn],
      tags: {
        Application: 'ModelDiscovery',
        Severity: 'High',
      },
    });
  }

  /**
   * Alarm: Model Discovery Lambda Errors
   *
   * Monitors the Lambda itself. The application-level RunFailures metric can
   * only be published by a handler that reached its emit call, so a timeout or
   * an init-time crash shows up here and nowhere else. Routed to the same topic
   * as a failed run: both mean the catalog stopped refreshing.
   */
  new aws.cloudwatch.MetricAlarm('modelDiscoveryLambdaErrors', {
    name: `${$app.name}-${$app.stage}-model-discovery-lambda-errors`,
    alarmDescription: 'Model discovery Lambda has errors',
    comparisonOperator: 'GreaterThanThreshold',
    evaluationPeriods: 1,
    metricName: 'Errors',
    namespace: 'AWS/Lambda',
    period: 300,
    statistic: 'Sum',
    threshold: 0,
    treatMissingData: 'notBreaching',
    dimensions: {
      FunctionName: modelDiscoveryFunction.name,
    },
    alarmActions: [dlqAlarmTopic.arn],
    tags: {
      Application: 'ModelDiscovery',
      Severity: 'High',
    },
  });

  /**
   * Alarm: Catalog rows rejected
   *
   * A rejected row is a contract failure, not a data gap: the write schema
   * refused something a source produced, so any occurrence is a work item.
   */
  new aws.cloudwatch.MetricAlarm('modelDiscoveryRowsRejected', {
    name: `${$app.name}-${$app.stage}-model-discovery-rows-rejected`,
    alarmDescription: 'Model discovery rejected one or more catalog rows - a source is producing invalid records',
    comparisonOperator: 'GreaterThanThreshold',
    evaluationPeriods: 1,
    metricName: 'CatalogRowsRejected',
    namespace: 'Lumina5/ModelDiscovery',
    period: 21600,
    statistic: 'Sum',
    threshold: 0,
    treatMissingData: 'notBreaching',
    dimensions: modelDiscoveryDimensions,
    alarmActions: [dlqAlarmTopic.arn],
    tags: {
      Application: 'ModelDiscovery',
      Severity: 'Medium',
    },
  });

  /**
   * Alarm: New price flag
   *
   * NewPriceFlags counts the flags that are new since the last complete run, so a
   * standing flag alarms once, and again only if its price or kind changes or it
   * clears and returns; newPriceFlags.ts has the exact rules. Scheduled runs are 6h
   * apart and the 1h period returns the alarm to OK between them, so each one with a
   * new flag sends its own message. A manual run within the hour can share one.
   *
   * Notify, not page (sec 10): discovery did not apply the source price it flagged,
   * so the risk is a stale price rather than a wrong charge. (A scheduled-pricing
   * flag may restore the build's own rate.) Every entry has to be explainable
   * line by line before discovery leaves report mode.
   */
  new aws.cloudwatch.MetricAlarm('modelDiscoveryPriceFlagged', {
    name: `${$app.name}-${$app.stage}-model-discovery-price-flagged`,
    alarmDescription:
      'Model discovery raised a price flag that is new since the last complete run. ' +
      'Review the price flags on the latest run under Admin > Models > Discovery.',
    comparisonOperator: 'GreaterThanThreshold',
    evaluationPeriods: 1,
    metricName: 'NewPriceFlags',
    namespace: 'Lumina5/ModelDiscovery',
    period: 3600,
    statistic: 'Sum',
    threshold: 0,
    treatMissingData: 'notBreaching',
    dimensions: modelDiscoveryDimensions,
    alarmActions: [dlqAlarmTopic.arn],
    tags: {
      Application: 'ModelDiscovery',
      Severity: 'Low',
    },
  });

  /**
   * Alarm: Docs parser row-count shift
   *
   * Notify, not page (sec 5.10): a parser whose row count moved sharply
   * run-over-run is the signature of a page restructure. It fires before the
   * bad data is actioned - a docs signal cannot hide a model on its own, so the
   * damage is still only a queue item at this point.
   */
  new aws.cloudwatch.MetricAlarm('modelDiscoveryDocsParserShift', {
    name: `${$app.name}-${$app.stage}-model-discovery-docs-parser-shift`,
    alarmDescription: 'A model discovery docs parser changed row count sharply - the source page likely restructured',
    comparisonOperator: 'GreaterThanThreshold',
    evaluationPeriods: 1,
    metricName: 'DocsParserRowShift',
    namespace: 'Lumina5/ModelDiscovery',
    period: 21600,
    statistic: 'Sum',
    threshold: 0,
    treatMissingData: 'notBreaching',
    dimensions: modelDiscoveryDimensions,
    alarmActions: [dlqAlarmTopic.arn],
    tags: {
      Application: 'ModelDiscovery',
      Severity: 'Low',
    },
  });

  /**
   * Alarm: Aggregator join-coverage collapse
   *
   * AggregatorJoinCoverage (0-100) is the fraction of catalog model IDs that an
   * aggregator matched during a discovery run. A sudden drop means the source
   * changed its model-id format: the run still returns HTTP 200, so RunFailures
   * stays zero while pricing/context-window data for unmatched models goes stale.
   * Maximum over three consecutive 6-hour periods (18h total): a period only
   * breaches when the best run in it is still below 50%, so a transient dip that
   * recovers within the same period does not fire. Minimum would breach on any
   * single bad run even after recovery.
   *
   * Routed to dlqAlarmTopic (Slack-subscribed) so alerts reach on-call directly.
   *
   * Metric emitted by: apps/workers/src/modelDiscovery/metrics.ts -> buildDiscoveryMetricData
   * Namespace: Lumina5/ModelDiscovery / AggregatorJoinCoverage
   * Dimensions: { Stage, Host: 'hosted', Aggregator } -- all three required;
   * omitting Aggregator would watch an empty series (INSUFFICIENT_DATA forever).
   * MUST STAY IN SYNC with the source names in sources/modelsDev.ts and sources/litellm.ts.
   */
  for (const aggregator of ['models.dev', 'litellm'] as const) {
    new aws.cloudwatch.MetricAlarm(`modelDiscoveryJoinCoverage-${aggregator}`, {
      name: `${$app.name}-${$app.stage}-model-discovery-join-coverage-${aggregator}`,
      alarmDescription: `Model discovery aggregator ${aggregator} join coverage below 50% for 3 consecutive runs - source model-id format may have changed`,
      comparisonOperator: 'LessThanThreshold',
      evaluationPeriods: 3,
      metricName: 'AggregatorJoinCoverage',
      namespace: 'Lumina5/ModelDiscovery',
      period: 21600, // 6 hours, the run cadence
      statistic: 'Maximum',
      threshold: 50,
      treatMissingData: 'notBreaching',
      dimensions: { Stage: $app.stage, Host: 'hosted', Aggregator: aggregator },
      alarmActions: [dlqAlarmTopic.arn],
      tags: {
        Application: 'ModelDiscovery',
        Severity: 'High',
      },
    });
  }

  // One stale client should not page; single stale pins are visible on the per-model dashboard.
  const DEPRECATED_MODEL_REQUESTS_PER_HOUR_THRESHOLD = 20;
  const DEPRECATED_MODEL_ALARM_PERIODS = 3;

  /**
   * Alarm: requests pinned to a deprecated model
   *
   * A model that 404s upstream reports itself; a stored pin on a deprecated
   * model is silent - the resolver upgrades it and the user sees a plausible
   * answer either way, so nobody files a ticket. It fires only on a sustained
   * rate: the resolver already serves every stale pin on its successor, so one
   * stale client is not worth an alarm, while a stale caller with real traffic
   * is. Notify, do not page.
   *
   * With treatMissingData=notBreaching it returns to OK after any hour below
   * the rate. Single stale pins stay visible per model on the model-sunset
   * dashboard.
   *
   * Metric emitted by: b4m-core/llm-adapters/src/modelSunsetMetrics.ts, from
   * resolveDeprecatedModelId - the last point that still sees the id the caller
   * asked for. Alarms match one exact dimension set, so this uses the Stage-only
   * datapoint; the per-model breakdown lives on the model-sunset dashboard.
   */
  new aws.cloudwatch.MetricAlarm('deprecatedModelRequest', {
    name: `${$app.name}-${$app.stage}-deprecated-model-request`,
    alarmDescription:
      'Requests pinned to a deprecated model are arriving at a sustained rate - a session or agent pin needs upgrading',
    comparisonOperator: 'GreaterThanThreshold',
    evaluationPeriods: DEPRECATED_MODEL_ALARM_PERIODS,
    datapointsToAlarm: DEPRECATED_MODEL_ALARM_PERIODS,
    metricName: 'DeprecatedModelRequest',
    namespace: 'Lumina5/ModelSunset',
    period: 3600, // 1 hour - stale pins are chronic, not a spike
    statistic: 'Sum',
    threshold: DEPRECATED_MODEL_REQUESTS_PER_HOUR_THRESHOLD,
    treatMissingData: 'notBreaching',
    dimensions: {
      Stage: $app.stage,
    },
    alarmActions: [dlqAlarmTopic.arn],
    tags: {
      Application: 'ModelSunset',
      Severity: 'Medium',
    },
  });

  /**
   * Alarm: a provider call fell back from a federated token to a static key
   *
   * Requests still succeed on the fallback, so nobody notices federation broke
   * unless this fires; any single fallback is worth a look. Notify, do not page.
   *
   * Metric emitted by: b4m-core/llm-adapters/src/providerCredentialMetrics.ts.
   * Alarms match one exact dimension set, so this uses the Stage-only fallback
   * metric; the per-provider split is on ProviderCredentialUse.
   */
  new aws.cloudwatch.MetricAlarm('providerCredentialFallback', {
    name: `${$app.name}-${$app.stage}-provider-credential-fallback`,
    alarmDescription:
      'An Anthropic or OpenAI call fell back from a federated token to the static key - check the token exchange',
    comparisonOperator: 'GreaterThanThreshold',
    evaluationPeriods: 1,
    metricName: 'ProviderCredentialFallback',
    namespace: 'Lumina5/ProviderCredential',
    period: 300, // 5 minutes
    statistic: 'Sum',
    threshold: 0,
    treatMissingData: 'notBreaching',
    dimensions: {
      Stage: $app.stage,
    },
    alarmActions: [dlqAlarmTopic.arn],
    tags: {
      Application: 'ProviderCredential',
      Severity: 'Medium',
    },
  });

  /**
   * Alarm: the REPL sandbox could not be constructed
   *
   * Both callers fail closed when `isolated-vm` will not load: the agent wake
   * drops code_execute and answers anyway, rlm-answer returns 503. Neither is
   * visible upstream - a wake without its compute lever looks like a wake, and
   * a 503 on one route looks transient. The cause this guards against (the
   * native addon missing from a deploy bundle) is total for a build, so this
   * fires on the first occurrence rather than a volume threshold. Page.
   *
   * Metric emitted by: b4m-core/agents/src/rlm/replSandboxMetrics.ts. Alarms
   * match one exact dimension set, so this uses the Stage-only datapoint; the
   * Caller dimension ('wake' | 'rlm-answer') is for attribution once notified.
   *
   * Metric names MUST STAY IN SYNC with that file; its tests pin the literals.
   */
  new aws.cloudwatch.MetricAlarm('replSandboxUnavailable', {
    name: `${$app.name}-${$app.stage}-repl-sandbox-unavailable`,
    alarmDescription:
      'The isolated REPL sandbox failed to construct - code_execute is dropped on wakes and rlm-answer is returning 503',
    comparisonOperator: 'GreaterThanThreshold',
    evaluationPeriods: 1,
    metricName: 'SandboxUnavailable',
    namespace: 'Lumina5/ReplSandbox',
    period: 300, // 5 minutes
    statistic: 'Sum',
    threshold: 0, // Alert on any occurrence
    treatMissingData: 'notBreaching',
    dimensions: {
      Stage: $app.stage,
    },
    alarmActions: [dlqAlarmTopic.arn],
    tags: {
      Application: 'ReplSandbox',
      Severity: 'High',
    },
  });

  /**
   * Alarm: Data Lake stuck-batch count
   *
   * The reconciler (hosted cron + self-host worker) samples the stuck-batch gauge once per
   * sweep; each forced-terminal batch is lost work for a user, but an occasional one is expected
   * noise (e.g. a browser tab closed mid-upload). Threshold 10 in one sample is a systemic
   * problem, not a one-off.
   *
   * Metric emitted by: packages/server-utils/src/utils/cloudwatch.ts -> recordStuckBatchGauge, wired from
   * apps/workers/src/cron/dataLakeBatchReconcile.ts's runStuckBatchSweep.
   * Namespace: Lumina5/DataLakeBatch / StuckBatches
   */
  new aws.cloudwatch.MetricAlarm('dataLakeStuckBatchesHigh', {
    name: `${$app.name}-${$app.stage}-data-lake-stuck-batches-high`,
    alarmDescription:
      'Data lake stuck-batch count crossed threshold - the reconciler is forcing an unusual number of batches terminal',
    comparisonOperator: 'GreaterThanThreshold',
    evaluationPeriods: 1,
    metricName: 'StuckBatches',
    namespace: 'Lumina5/DataLakeBatch',
    period: 86400, // 1 day - matches the once-per-sweep sample cadence
    statistic: 'Maximum',
    threshold: 10,
    treatMissingData: 'notBreaching',
    alarmActions: [dlqAlarmTopic.arn],
    tags: {
      Application: 'DataLakeBatch',
      Severity: 'Medium',
    },
  });

  /**
   * Alarm: taxonomy tag-apply skips
   *
   * Counts files whose optimistic-concurrency check LOST during a taxonomy apply - tags the user
   * asked for that were never written. A single skip is benign and expected under load (two writers
   * touched one file's tags), which is why this alarms on a SUSTAINED rate rather than on any skip
   * at all: three consecutive hours with a non-zero sum. The expected steady state is zero, so a
   * burst inside one hour stays quiet and a persistent contention problem does not.
   *
   * `Sum` over `Maximum` because the metric is deliberately dimensionless (matching the
   * low-cardinality convention in applyTaxonomySuggestions) and its value is the per-call skip
   * count - so the aggregate rate is the signal, and there is no per-lake breakdown to take a max
   * over. Threshold is a starting point to tune once there is a baseline.
   *
   * This became worth watching when #2274 shipped PUT /api/data-lakes/:id/files/:fabFileId/tags, a
   * second door mutating tags under the same `fileTagPrefix` a taxonomy apply merges into and
   * documented as "last-writer-partially-wins, deliberately" - so the contention this counts is now
   * reachable by ordinary use rather than by an unusual overlap. Until now nothing watched it, and
   * the only other trace was a logger.warn nothing alarms on.
   *
   * Metric emitted by: packages/server-utils/src/utils/cloudwatch.ts -> recordTaxonomyTagsApplySkipped, wired from
   * pages/api/data-lakes/batches/[batchId]/apply-taxonomy.ts.
   * Namespace: Lumina5/DataLakeBatch / TaxonomyTagsApplySkipped
   */
  new aws.cloudwatch.MetricAlarm('dataLakeTaxonomyTagsApplySkippedSustained', {
    name: `${$app.name}-${$app.stage}-data-lake-taxonomy-tags-apply-skipped-sustained`,
    alarmDescription:
      'Taxonomy tag applies have been losing their concurrency check for three hours running - tags users asked for are not being written',
    comparisonOperator: 'GreaterThanThreshold',
    // Three periods with the default all-must-breach rule, so this needs three CONSECUTIVE
    // breaching hours. Left implicit rather than spelling out datapointsToAlarm, which no other
    // alarm in this file sets.
    evaluationPeriods: 3,
    metricName: 'TaxonomyTagsApplySkipped',
    namespace: 'Lumina5/DataLakeBatch',
    period: 3600, // 1 hour
    statistic: 'Sum',
    threshold: 0,
    // No emission means no applies ran, which is not a problem. Steady state is zero either way.
    treatMissingData: 'notBreaching',
    alarmActions: [dlqAlarmTopic.arn],
    tags: {
      Application: 'DataLakeBatch',
      Severity: 'Low',
    },
  });

  /**
   * Alarm: data-lake retrieval scanned only a budgeted prefix of the corpus
   *
   * A truncated scan returns a well-formed, plausibly-ranked result set built from an INCOMPLETE
   * corpus, so it is invisible from the outside: no error, no empty result, nobody files a
   * ticket. This is the alarm the $vectorSearch cutover work asked for - the first lake to
   * outgrow DATA_LAKE_SEARCH_MAX_FILES_DEFAULT (5,000) or DATA_LAKE_SEARCH_MAX_CHUNKS_DEFAULT
   * (100,000) would otherwise degrade quietly.
   *
   * Threshold 0 over one hour: steady state is genuinely zero (the whole production corpus is
   * well under both budgets today), so a single truncated search is the signal, and waiting for
   * a sustained rate would just mean more users get short-corpus answers first. The operator
   * response is to raise the budget or shard the lake, which is not urgent enough to page -
   * hence Medium, matching deprecatedModelRequest's "silent, needs a human decision" shape.
   *
   * Routed to the shared dlqAlarmTopic, as every data-lake alarm here now is: it is the only
   * topic in this file carrying a Slack-forwarding subscription (infra/dlqAlarms.ts subscribes it
   * to the generic alarm notifier). A dedicated topic deploys with no subscriber and alarms into
   * a void, which is what the data-lake family did until this was corrected.
   *
   * Metric emitted by: b4m-core/services/src/dataLakeService/scanTruncationMetrics.ts ->
   * reportScanTruncation, wired from both public search entrypoints in semanticDataLakeSearch.ts.
   * Namespace: Lumina5/DataLakeRetrieval / ScanTruncated
   * Alarms on the Stage-only dimension set; the Cause/Entrypoint set is for attribution only.
   */
  new aws.cloudwatch.MetricAlarm('dataLakeScanTruncated', {
    name: `${$app.name}-${$app.stage}-data-lake-scan-truncated`,
    alarmDescription:
      'A data-lake search ranked only a budgeted prefix of the corpus - retrieval is returning incomplete results without erroring',
    comparisonOperator: 'GreaterThanThreshold',
    evaluationPeriods: 1,
    metricName: 'ScanTruncated',
    namespace: 'Lumina5/DataLakeRetrieval',
    period: 3600, // 1 hour
    statistic: 'Sum',
    threshold: 0,
    dimensions: { Stage: $app.stage },
    // No emission means no search truncated, which is the healthy state.
    treatMissingData: 'notBreaching',
    alarmActions: [dlqAlarmTopic.arn],
    tags: {
      Application: 'DataLakeRetrieval',
      Severity: 'Medium',
    },
  });

  /**
   * Alarm: a single data-lake ANN query approached the request timeout.
   *
   * A first production ANN query took 49.2s end to end; the identical query immediately after took
   * 2.6s, on a warm container with an already-open Mongo connection. 45.4s of the first was
   * unaccounted for after the query embedding and the scope filters - consistent with Atlas
   * faulting the vector index in from disk on first touch, though that attribution was a
   * hypothesis at filing time and is precisely what this metric exists to confirm or refute. So
   * the failure is not a slow system, it is a cliff the steady state gives no warning of, and the
   * counters in this namespace cannot see it at all: a 49s search and a 2s search publish
   * identical AnnHits.
   *
   * WHAT A FIRING DOES AND DOES NOT MEAN. The metric is emitted from the shared ranking core, so
   * it covers both retrieval entrypoints, and they do not share a deadline:
   *   - POST /api/data-lakes/semantic-search runs on the frontend server Lambda, capped at 60s
   *     (infra/web.ts). Here a slow query is a correctness cliff - it returns a timeout, not a
   *     slow result.
   *   - the search_knowledge_base chat tool runs on ChatCompletion, an always-on Fargate service
   *     with no comparable ceiling (infra/chatCompletion.ts). Here the same query is a bad wait,
   *     not a failure.
   * The datapoint does not say which one produced it - the caller that knows is the HTTP route or
   * the tool, several frames above the emitter, and threading it down would change a shared
   * service signature for a purely diagnostic gain. So treat a firing as "an ANN query went
   * pathological somewhere", then use the Backend dimension and the route's own logs to place it.
   *
   * Threshold 30s: an order of magnitude above the observed steady state (2.5-2.9s) and half the
   * Lambda budget, so it fires with time left to act and no plausible false positive on either
   * entrypoint.
   *
   * Maximum, not a percentile. The metric is already a per-search maximum across models, and the
   * question is whether ANY single index touch went pathological - which a percentile over a
   * route serving single-digit requests per day cannot answer honestly, since p99 of one sample
   * is that sample. Revisit as p99 if volume grows.
   *
   * This watches the approach to the ceiling, not the crossing of it: a query that overruns the
   * Lambda never returns, so it publishes nothing. A timeout shows up as this alarm's SILENCE
   * plus a 5xx - which is why this alarm does not on its own close the timeout risk, and why the
   * keep-warm option in the originating issue stays open.
   *
   * Metric emitted by: b4m-core/services/src/dataLakeService/dataLakeSearchMetrics.ts ->
   * recordDataLakeSearchMetrics (ANN_QUERY_DURATION_METRIC).
   * Namespace: Lumina5/DataLakeRetrieval / AnnQueryDurationMs
   * Alarms on the Stage-only dimension set; the Backend set is for attribution only.
   */
  new aws.cloudwatch.MetricAlarm('dataLakeAnnQuerySlow', {
    name: `${$app.name}-${$app.stage}-data-lake-ann-query-slow`,
    alarmDescription:
      'A data-lake ANN query took over 30s. On POST /api/data-lakes/semantic-search that is most of the 60s Lambda budget and the next one may time out; from the chat tool it is a bad wait. Check which entrypoint before escalating',
    comparisonOperator: 'GreaterThanThreshold',
    evaluationPeriods: 1,
    metricName: 'AnnQueryDurationMs',
    namespace: 'Lumina5/DataLakeRetrieval',
    period: 300, // 5 minutes
    statistic: 'Maximum',
    threshold: 30000, // 30 seconds in milliseconds, against the 60s Lambda timeout
    dimensions: { Stage: $app.stage },
    // No emission means no ANN query ran anywhere, which is the common state - the HTTP route in
    // particular has served single-digit requests per day.
    treatMissingData: 'notBreaching',
    alarmActions: [dlqAlarmTopic.arn],
    tags: {
      Application: 'DataLakeRetrieval',
      Severity: 'Medium',
    },
  });

  /**
   * Alarm: data-lake search is falling back from vector search to the bounded scan.
   *
   * Sums two per-search signals: the Atlas index status check reported the primary model's index
   * as not queryable (a status-check error counts, and the status is cached for 60s), and the
   * primary model's $vectorSearch threw. Either way the search still answers, from a scan capped
   * by the search budgets, so results degrade with no error.
   *
   * Fires on fallback in 3 of the last 4 fifteen-minute periods, i.e. about 45 minutes of an
   * hour. A transient blip (one throw, one 60s cached not-queryable status) lasts well under 15
   * minutes, so it can touch at most two adjacent periods and cannot fire this. An index that is
   * rebuilding or unreachable keeps failing every search and does. The flip side: on a stage with
   * too little search traffic to land a search in 3 of 4 periods, a real outage stays quiet here
   * and shows only on the dashboard and in the warn logs.
   *
   * Metric emitted by: b4m-core/services/src/dataLakeService/dataLakeSearchMetrics.ts ->
   * recordDataLakeSearchMetrics (VECTOR_INDEX_NOT_QUERYABLE_METRIC, ANN_QUERY_FAILED_METRIC).
   * Namespace: Lumina5/DataLakeRetrieval / VectorIndexNotQueryable, AnnQueryFailed
   * Alarms on the Stage-only dimension set; the Backend set is for attribution only.
   * AnnServedNothing is published alongside but not alarmed: its no-ready-files and
   * ready-files-within-lag reasons are expected states during a backfill or right after ingest.
   */
  new aws.cloudwatch.MetricAlarm('dataLakeVectorSearchFallback', {
    name: `${$app.name}-${$app.stage}-data-lake-vector-search-fallback`,
    alarmDescription:
      'Data-lake searches have been falling back from vector search to the bounded scan for most of the last hour (index not queryable or $vectorSearch failing). Results still return but rank only a budgeted part of the corpus. Check the Atlas search index status and the semanticSearch warn logs',
    comparisonOperator: 'GreaterThanThreshold',
    evaluationPeriods: 4,
    datapointsToAlarm: 3,
    threshold: 0,
    metricQueries: [
      {
        id: 'notQueryable',
        returnData: false,
        metric: {
          metricName: 'VectorIndexNotQueryable',
          namespace: 'Lumina5/DataLakeRetrieval',
          period: 900, // 15 minutes
          stat: 'Sum',
          dimensions: { Stage: $app.stage },
        },
      },
      {
        id: 'queryFailed',
        returnData: false,
        metric: {
          metricName: 'AnnQueryFailed',
          namespace: 'Lumina5/DataLakeRetrieval',
          period: 900, // 15 minutes
          stat: 'Sum',
          dimensions: { Stage: $app.stage },
        },
      },
      {
        id: 'fallbacks',
        returnData: true,
        label: 'Searches that fell back to the scan',
        // FILL so a period with only one of the two series still sums instead of going missing.
        expression: 'FILL(notQueryable, 0) + FILL(queryFailed, 0)',
      },
    ],
    // No emission means no search fell back, the healthy state.
    treatMissingData: 'notBreaching',
    alarmActions: [dlqAlarmTopic.arn],
    tags: {
      Application: 'DataLakeRetrieval',
      Severity: 'Medium',
    },
  });

  /**
   * Alarm: the vector index keep-warm cron keeps failing.
   *
   * The handler throws when any index fails to warm, so the Lambda's own Errors metric already
   * covers a failed warm plus a timeout, OOM or init crash that a custom metric would miss. Runs
   * every 5 minutes; 3 of 3 periods means 15 minutes of consecutive failures, so one failed warm
   * (the next run is the retry) does not fire it. Only on scheduled stages, where the cron exists.
   */
  if (dataLakeVectorIndexKeepWarmCron) {
    new aws.cloudwatch.MetricAlarm('dataLakeVectorIndexKeepWarmErrors', {
      name: `${$app.name}-${$app.stage}-data-lake-vector-index-keep-warm-errors`,
      alarmDescription:
        'The data-lake vector index keep-warm Lambda has failed for 15 minutes straight (an index failed to warm, timeout, OOM or crash). Searches may hit a cold index and fall back to the scan',
      comparisonOperator: 'GreaterThanThreshold',
      evaluationPeriods: 3,
      datapointsToAlarm: 3,
      metricName: 'Errors',
      namespace: 'AWS/Lambda',
      period: 300,
      statistic: 'Sum',
      threshold: 0,
      treatMissingData: 'notBreaching',
      dimensions: { FunctionName: dataLakeVectorIndexKeepWarmCron.nodes.function.name },
      alarmActions: [dlqAlarmTopic.arn],
      tags: {
        Application: 'DataLakeRetrieval',
        Severity: 'Medium',
      },
    });
  }

  /**
   * Alarm: forced retrieval answering large lakes from a by-name cut
   *
   * A turn whose candidates were cut to the 100-file cap (the lake, plus the library when the turn
   * includes it) publishes 1 (by-name cut) or 0 (relevance pick), so the Stage-only Average is
   * the by-name share. A turn whose 1000-row listing overflowed but left <= 100 servable files
   * publishes nothing. The share is Sum / SampleCount in metric math so a day with one turn, where
   * a single cut reads as 100%, cannot fire: the alarm needs 2+ turns. Volume is low (about 16
   * large-lake turns in 14 days on production), hence a daily period and a >50% bar, against a
   * pre-fix rate of 7 of 16.
   *
   * relevance-unavailable cuts count too: EnableDataLakeVectorSearch off, Atlas vector search not
   * available (self-host), or that setting failing to read. The first two fire on any day with
   * 2+ large turns, which is a config to fix; a read failure is logged as a warn on the turn.
   *
   * Metric emitted by: b4m-core/services/src/llm/forcedRetrievalSelectionMetrics.ts ->
   * recordForcedRetrievalCutMetrics.
   * Namespace: Lumina5/DataLakeRetrieval / ForcedRetrievalByNameCut
   * Alarms on the Stage-only dimension set; the second set adds an attribution dimension.
   */
  new aws.cloudwatch.MetricAlarm('forcedRetrievalByNameCut', {
    name: `${$app.name}-${$app.stage}-forced-retrieval-by-name-cut`,
    alarmDescription:
      'Over half of a day of large-lake forced-retrieval turns (min 2) were cut by file name instead of relevance. Check the Reason series on the data-lake search dashboard: deadline points at the vector index, relevance-unavailable at the EnableDataLakeVectorSearch setting or Atlas vector search availability (or a warn that the setting could not be read)',
    comparisonOperator: 'GreaterThanThreshold',
    evaluationPeriods: 1,
    threshold: 0.5,
    metricQueries: [
      {
        id: 'byName',
        returnData: false,
        metric: {
          metricName: 'ForcedRetrievalByNameCut',
          namespace: 'Lumina5/DataLakeRetrieval',
          period: 86400, // 1 day
          stat: 'Sum',
          dimensions: { Stage: $app.stage },
        },
      },
      {
        id: 'turns',
        returnData: false,
        metric: {
          metricName: 'ForcedRetrievalByNameCut',
          namespace: 'Lumina5/DataLakeRetrieval',
          period: 86400, // 1 day
          stat: 'SampleCount',
          dimensions: { Stage: $app.stage },
        },
      },
      {
        id: 'rate',
        returnData: true,
        label: 'By-name share (min 2 turns)',
        expression: 'IF(turns >= 2, byName / turns, 0)',
      },
    ],
    // No emission means no large-lake turn ran, the usual state on most days.
    treatMissingData: 'notBreaching',
    alarmActions: [dlqAlarmTopic.arn],
    tags: {
      Application: 'DataLakeRetrieval',
      Severity: 'Medium',
    },
  });

  // Two daily truncated runs mean the reconciliation repeatedly leaves subscriptions unchecked.
  new aws.cloudwatch.MetricAlarm('subscriptionReconciliationTruncated', {
    name: `${$app.name}-${$app.stage}-subscription-reconciliation-truncated`,
    alarmDescription: 'Subscription reconciliation exhausted its time budget on two consecutive daily periods',
    comparisonOperator: 'GreaterThanThreshold',
    evaluationPeriods: 2,
    datapointsToAlarm: 2,
    metricName: 'ReconciliationTruncated',
    namespace: 'Lumina5/Billing',
    dimensions: { Stage: $app.stage },
    period: 86400,
    statistic: 'Maximum',
    threshold: 0,
    treatMissingData: 'notBreaching',
    alarmActions: [dlqAlarmTopic.arn],
    tags: { Application: 'Billing', Severity: 'Medium' },
  });

  // Emitted by apps/workers/src/lib/userSubscriptions/billingBackstop.ts (the invoice webhook) and the
  // reconciliation cron. Each is a customer Stripe is billing with no one-to-one row, so one is enough to page.
  const billingBackstopAlarms = [
    {
      id: 'duplicateLiveSubscription',
      slug: 'duplicate-live-subscription',
      metricName: 'DuplicateLiveSubscription',
      description: 'A customer has a second live Stripe subscription for the same plan (see Admin > Subscriptions)',
    },
    {
      id: 'renewalWithoutRow',
      slug: 'renewal-without-row',
      metricName: 'RenewalWithoutRow',
      description: 'A paid Stripe renewal has no Subscription row (see Admin > Subscriptions > Mismatched)',
    },
  ];
  for (const { id, slug, metricName, description } of billingBackstopAlarms) {
    new aws.cloudwatch.MetricAlarm(id, {
      name: `${$app.name}-${$app.stage}-${slug}`,
      alarmDescription: description,
      comparisonOperator: 'GreaterThanThreshold',
      evaluationPeriods: 1,
      metricName,
      namespace: 'Lumina5/Billing',
      dimensions: { Stage: $app.stage },
      period: 300,
      statistic: 'Sum',
      threshold: 0,
      treatMissingData: 'notBreaching',
      alarmActions: [dlqAlarmTopic.arn],
      tags: { Application: 'Billing', Severity: 'High' },
    });
  }

  /**
   * Alarm: Data Lake un-chunked rescue sweep, failing enqueues
   *
   * Every failure here is a file that stayed un-chunked for another day: the sweep found it,
   * could not hand it to the queue, and the next run has to find it again. A file left
   * un-chunked is invisible to retrieval, so this is silent data loss from a user's point of
   * view, which is why the threshold is ANY failure rather than proportional to the run budget.
   *
   * The tolerance is in the evaluation periods, not the threshold. A run of at most 500 files can
   * lose one to an SQS blip and recover on the next day's run, so a single failing day is not
   * worth paging on; a threshold of `> 0` sustained across three daily periods is. Sizing it the
   * other way (a count threshold over one day) is what would hide the failure that actually
   * matters: one poison file that fails its send on every run contributes 1/day forever, so any
   * threshold above zero never fires on the exact steady-state data loss this alarm is for.
   *
   * Deliberately NOT alarmed on: a run reporting zero rescues. That is the healthy steady state
   * on most installs. The gated-off and threw cases are what a zero used to hide, and they are
   * readable off ChunkRescueRuns's `outcome` dimension instead of by inference from a silent
   * counter - alarming on the counter's absence would page every quiet day.
   *
   * Metric emitted by: packages/server-utils/src/utils/cloudwatch.ts -> recordChunkRescueSweep, wired from
   * apps/workers/src/cron/dataLakeBatchReconcile.ts's rescue sweep.
   * Namespace: Lumina5/DataLakeBatch / ChunkRescueFailures, dimension Stage=<this stage>. The
   * emitter writes both a stage-less and a `{ Stage }`-scoped stream (a dimensioned metric is a
   * distinct stream in CloudWatch); this alarm reads the scoped one so a dev-stage sweep failure
   * no longer counts toward production's threshold, matching the `Stage`-dimension pattern
   * `anthropicRateLimitErrors` above and `feedbackDeliveryFailures` below already use.
   */
  new aws.cloudwatch.MetricAlarm('dataLakeChunkRescueFailuresHigh', {
    name: `${$app.name}-${$app.stage}-data-lake-chunk-rescue-failures-high`,
    alarmDescription:
      'Data lake un-chunked rescue sweep is failing to enqueue - files are staying un-chunked and unretrievable',
    comparisonOperator: 'GreaterThanThreshold',
    evaluationPeriods: 3, // three consecutive daily runs, so a one-off SQS blip does not page
    metricName: 'ChunkRescueFailures',
    namespace: 'Lumina5/DataLakeBatch',
    dimensions: { Stage: $app.stage }, // the scoped stream; the stage-less one is every stage at once
    period: 86400, // 1 day - matches the daily cron that emits it
    statistic: 'Sum', // a counter per run, unlike StuckBatches' gauge sample
    threshold: 0, // any failure at all; see the docblock on why a count threshold hides the real case
    treatMissingData: 'notBreaching',
    alarmActions: [dlqAlarmTopic.arn],
    tags: {
      Application: 'DataLakeBatch',
      Severity: 'Medium',
    },
  });

  /**
   * Alarm: Data Lake Chunk Rescue Sweep Threw
   *
   * The sibling alarm above counts files the sweep could not enqueue. This one covers the case
   * where there were no per-file failures to count because the sweep never got that far: it threw,
   * the cron caught it, and reported `outcome: 'failed'` with both counters at zero. Read only by
   * ChunkRescueFailures, that day is indistinguishable from a clean run - which is the exact hole
   * the outcome dimension was added to close, so it needs its own alarm to be worth emitting.
   *
   * A throw is more severe than a per-file enqueue failure (no file is rescued at all, not one),
   * but a single one is still within blip range for a cron that talks to Mongo and SQS, so the
   * tolerance is two consecutive daily runs rather than the sibling's three.
   *
   * Not covered by anything else: this cron's log group is not in infra/logMonitor.ts's
   * individualLogGroups, so its logger.error is neither Slacked nor alarmed, and the function has
   * no AWS/Lambda Errors alarm either - the throw is caught, so the invocation succeeds.
   *
   * Metric emitted by: packages/server-utils/src/utils/cloudwatch.ts -> recordChunkRescueSweep, with the 'failed'
   * outcome supplied by apps/workers/src/cron/dataLakeBatchReconcile.ts's catch.
   * Namespace: Lumina5/DataLakeBatch / ChunkRescueRuns, dimensions outcome=failed + Stage=<this
   * stage>. Unlike the stage rollups elsewhere in this file, the scoped Runs stream keeps
   * `outcome` alongside `Stage` - a `{ Stage }`-only Runs stream counts every run, healthy ones
   * included, so `Sum > 0` against it would page daily on a working sweep.
   */
  new aws.cloudwatch.MetricAlarm('dataLakeChunkRescueSweepFailing', {
    name: `${$app.name}-${$app.stage}-data-lake-chunk-rescue-sweep-failing`,
    alarmDescription:
      'Data lake un-chunked rescue sweep is throwing - no files are being rescued and the failure counter reads zero',
    comparisonOperator: 'GreaterThanThreshold',
    evaluationPeriods: 2, // two consecutive daily runs; one throw is a blip, two is a broken sweep
    metricName: 'ChunkRescueRuns',
    namespace: 'Lumina5/DataLakeBatch',
    // 'disabled' and 'swept' share the metric and must not fire; Stage keeps another stage's
    // broken sweep from paging this one. Both dimensions must match the emitted stream exactly -
    // CloudWatch treats each dimension combination as its own stream, so dropping either one here
    // points the alarm at a stream nothing writes, which reads identically to a healthy sweep.
    dimensions: { outcome: 'failed', Stage: $app.stage },
    period: 86400, // 1 day - matches the daily cron that emits it
    statistic: 'Sum',
    threshold: 0, // any throw at all
    treatMissingData: 'notBreaching', // a day with no failed run emits no datapoint for this dimension
    alarmActions: [dlqAlarmTopic.arn],
    tags: {
      Application: 'DataLakeBatch',
      Severity: 'Medium',
    },
  });

  /**
   * Alarm: Feedback Delivery Failure
   *
   * A user submitted feedback and it failed to reach at least one enabled channel or recipient -
   * the submission is saved, but nobody was notified of the failure. This also fires on a PARTIAL
   * failure (one bad address in a multi-recipient list) even though the response still reports
   * `delivered: true` for the channel overall - alerting on that is deliberate, since a silently
   * dropped recipient is exactly the kind of gap this pair of alarms exists to surface. Feedback
   * volume is low, so any loss is worth investigating; threshold 0 means one failure alarms.
   *
   * Routed to the shared dlqAlarmTopic (not a dedicated topic) to reuse its existing
   * Slack-forwarding subscription rather than duplicating that wiring for a single alarm.
   *
   * Metric emitted by: packages/server-utils/src/utils/cloudwatch.ts -> recordFeedbackDeliveryFailure, wired
   * from packages/server-utils/src/integrations/slack/slack.ts's postFeedbackToSlack and
   * pages/api/feedback/index.ts's email path.
   * Namespace: Lumina5/FeedbackDelivery / DeliveryFailed. Reads the coarse `{ Stage }`-only
   * rollup entry (see buildFeedbackDeliveryFailureMetrics), the same pattern
   * `anthropicRateLimitErrors` above uses - scoping by the actual deploying stage rather than a
   * dimensionless or binary production/non-production split means this alarm only ever matches
   * failures from ITS OWN stage, so the dev-stage deployment of this alarm can receive data too,
   * and an unrelated PR-preview's failures never trip either the dev or production alarm.
   */
  new aws.cloudwatch.MetricAlarm('feedbackDeliveryFailures', {
    name: `${$app.name}-${$app.stage}-feedback-delivery-failures`,
    alarmDescription: 'Feedback delivery failed for at least one channel or recipient',
    comparisonOperator: 'GreaterThanThreshold',
    evaluationPeriods: 1,
    metricName: 'DeliveryFailed',
    namespace: 'Lumina5/FeedbackDelivery',
    period: 300,
    statistic: 'Sum',
    threshold: 0,
    treatMissingData: 'notBreaching',
    dimensions: { Stage: $app.stage },
    alarmActions: [dlqAlarmTopic.arn],
    tags: {
      Application: 'FeedbackDelivery',
      Severity: 'High',
    },
  });

  /**
   * Alarm: Feedback Delivery Misconfigured
   *
   * The ticket's own opening scenario: an admin left Slack/email feedback enabled but never
   * finished configuring it (no webhook URL, or no recipient list) - not a hard error, so it
   * never trips `feedbackDeliveryFailures` above, but it is exactly the "fails silently" case
   * this pair of alarms exists to close. Deliberate operator choices ('disabled',
   * 'nonprod_unconfigured') do not emit the rollup this reads - see
   * buildFeedbackDeliverySkippedMetrics - so this alarm never pages for a setting an admin chose.
   *
   * Metric emitted by: packages/server-utils/src/utils/cloudwatch.ts -> recordFeedbackDeliverySkipped, wired from
   * the same two call sites as feedbackDeliveryFailures above.
   * Namespace: Lumina5/FeedbackDelivery / DeliverySkipped, Stage-scoped identically.
   */
  new aws.cloudwatch.MetricAlarm('feedbackDeliveryMisconfigured', {
    name: `${$app.name}-${$app.stage}-feedback-delivery-misconfigured`,
    alarmDescription: 'Feedback delivery is enabled but not actually configured (no webhook URL or no recipients)',
    comparisonOperator: 'GreaterThanThreshold',
    evaluationPeriods: 1,
    metricName: 'DeliverySkipped',
    namespace: 'Lumina5/FeedbackDelivery',
    period: 300,
    statistic: 'Sum',
    threshold: 0,
    treatMissingData: 'notBreaching',
    dimensions: { Stage: $app.stage },
    alarmActions: [dlqAlarmTopic.arn],
    tags: {
      Application: 'FeedbackDelivery',
      Severity: 'Medium',
    },
  });

  /**
   * Alarm: Quest processing failures
   *
   * Before this, a quest whose processing threw was only visible on the client (its own error
   * reply, or the generic fallback) and in application logs - nothing paged or dashboarded, so
   * detection was "a user complains". Staging measurement: every quest carrying the generic
   * fallback reply was masking a distinct underlying error (one, an invalid API key, reached 172
   * users before anyone noticed), so this alarms on the raw failure count rather than waiting for
   * a single error class to dominate.
   *
   * Metric emitted by: apps/client/server/chatCompletion/processingFailedMetric.ts, from the
   * failure path of internal /process. The CLI SSE/WS, session turns and embed chat surfaces emit the same metric
   * under their own Surface value but are deliberately not alarmed until a base rate exists: their
   * failure definition differs and embed takes public traffic. Alarms match one exact dimension set.
   */
  new aws.cloudwatch.MetricAlarm('questProcessingFailures', {
    name: `${$app.name}-${$app.stage}-quest-processing-failures`,
    alarmDescription: 'Quest processing (/process) is failing on the ChatCompletion service',
    comparisonOperator: 'GreaterThanThreshold',
    evaluationPeriods: 1,
    metricName: QUEST_METRICS.ProcessingFailed,
    namespace: QUESTS_NAMESPACE,
    period: 300, // 5 minutes
    statistic: 'Sum',
    threshold: 5,
    treatMissingData: 'notBreaching',
    dimensions: { Stage: $app.stage, Surface: '/process' },
    alarmActions: [dlqAlarmTopic.arn],
    tags: {
      Application: 'Quests',
      Severity: 'High',
    },
  });

  /**
   * Alarm: Quest callback delivery exhausted its retries
   *
   * A generation callback whose claim was lost or crashed on every redispatch was moved to
   * `failed`. Steady state is 0. Webhook delivery failures never reach this metric (the delivery
   * handler marks them failed itself; the generation-callback DLQ alarm covers them).
   * Single period: each reclaim resets dispatchedAt for the whole cohort, so exhaustions land in
   * one sweep run and a multi-period window would rarely see consecutive datapoints.
   *
   * Metric emitted by: apps/workers/src/cron/questTimeoutSweep.ts -> failExhaustedCallbacks.
   * Namespace: QUESTS_NAMESPACE, dimensioned by Stage only (the sweep emits { Stage }).
   */
  new aws.cloudwatch.MetricAlarm('questCallbackLimitReached', {
    name: `${$app.name}-${$app.stage}-quest-callback-limit-reached`,
    alarmDescription: 'Quest generation callbacks are failing: redispatch retries exhausted',
    comparisonOperator: 'GreaterThanThreshold',
    evaluationPeriods: 1,
    metricName: QUEST_METRICS.TimeoutSweepCallbacksFailedLimitReached,
    namespace: QUESTS_NAMESPACE,
    period: 300, // 5 minutes
    statistic: 'Sum',
    threshold: 0,
    treatMissingData: 'notBreaching',
    dimensions: { Stage: $app.stage },
    alarmActions: [dlqAlarmTopic.arn],
    tags: {
      Application: 'Quests',
      Severity: 'High',
    },
  });

  /**
   * Alarm: Quest callback past the redispatch horizon
   *
   * A callback whose last claim aged past the 72h redispatch horizon was failed. Steady state is
   * ~0, so non-zero after the one-time historical backlog drain means a claim went unswept for
   * 72h (the sweep was down or erroring and has since resumed). A sweep that is down right now
   * emits nothing, which notBreaching reads as OK. Fires on a single period: any occurrence is a
   * signal. The historical backlog was already drained when the sweep shipped, so deploying this
   * alarm does not page.
   *
   * Metric emitted by: apps/workers/src/cron/questTimeoutSweep.ts -> failExhaustedCallbacks.
   */
  new aws.cloudwatch.MetricAlarm('questCallbackHorizonPassed', {
    name: `${$app.name}-${$app.stage}-quest-callback-horizon-passed`,
    alarmDescription: 'Quest generation callbacks aged past the 72h redispatch horizon and were failed',
    comparisonOperator: 'GreaterThanThreshold',
    evaluationPeriods: 1,
    metricName: QUEST_METRICS.TimeoutSweepCallbacksFailedHorizonPassed,
    namespace: QUESTS_NAMESPACE,
    period: 300, // 5 minutes
    statistic: 'Sum',
    threshold: 0,
    treatMissingData: 'notBreaching',
    dimensions: { Stage: $app.stage },
    alarmActions: [dlqAlarmTopic.arn],
    tags: {
      Application: 'Quests',
      Severity: 'High',
    },
  });

  /**
   * Alarm: Quest callback re-enqueued after a lost claim
   *
   * The sweep re-enqueued callbacks stuck at `dispatched` whose queue message never arrived - a
   * message lost after its claim, distinct from a claim never made. Some rate is normal; a
   * sustained one means the queue is dropping claimed callbacks. Three periods to ride out a
   * single stale re-send.
   *
   * Metric emitted by: apps/workers/src/cron/questTimeoutSweep.ts -> redispatchStaleCallbacks.
   */
  new aws.cloudwatch.MetricAlarm('questStaleCallbackReenqueued', {
    name: `${$app.name}-${$app.stage}-quest-stale-callback-reenqueued`,
    alarmDescription: 'Quest generation callbacks are being re-enqueued after their claim message was lost',
    comparisonOperator: 'GreaterThanThreshold',
    evaluationPeriods: 3,
    metricName: QUEST_METRICS.TimeoutSweepStaleCallbacksReenqueued,
    namespace: QUESTS_NAMESPACE,
    period: 300, // 5 minutes
    statistic: 'Sum',
    threshold: 0,
    treatMissingData: 'notBreaching',
    dimensions: { Stage: $app.stage },
    alarmActions: [dlqAlarmTopic.arn],
    tags: {
      Application: 'Quests',
      Severity: 'High',
    },
  });

  /**
   * Alarm: Stale voice credit hold settled by the sweep
   *
   * The stale-hold sweep settled a voice hold no client ever ended. Steady state is 0: a
   * non-zero count means the client hold leak is back. A single genuine browser crash can also
   * trip it, hence Medium.
   *
   * Metric emitted by: apps/workers/src/cron/voiceHoldSweep.ts -> handler.
   * Namespace: VOICE_NAMESPACE, dimensioned by Stage only (the handler emits { Stage }).
   */
  new aws.cloudwatch.MetricAlarm('voiceStaleHoldsSettled', {
    name: `${$app.name}-${$app.stage}-voice-stale-holds-settled`,
    alarmDescription:
      'The stale voice hold sweep settled a credit hold no client ended: the voice hold leak may be back',
    comparisonOperator: 'GreaterThanThreshold',
    evaluationPeriods: 1,
    metricName: VOICE_METRICS.HoldSweepSettled,
    namespace: VOICE_NAMESPACE,
    period: 300, // 5 minutes, one sweep run
    statistic: 'Sum',
    threshold: 0,
    treatMissingData: 'notBreaching',
    dimensions: { Stage: $app.stage },
    alarmActions: [dlqAlarmTopic.arn],
    tags: {
      Application: 'Voice',
      Severity: 'Medium',
    },
  });

  /**
   * Alarm: Stale voice hold sweep cannot settle a hold
   *
   * A hold's settlement threw, or the whole run did (database unreachable, query error). The hold
   * stays charged and the next run retries it, so failures in two of three runs are a stuck
   * sweep, not a blip. Two of three rather than three in a row: a period with no run reads as
   * not breaching and would reset the streak.
   *
   * Metric emitted by: apps/workers/src/cron/voiceHoldSweep.ts -> handler.
   */
  new aws.cloudwatch.MetricAlarm('voiceHoldSweepFailures', {
    name: `${$app.name}-${$app.stage}-voice-hold-sweep-failures`,
    alarmDescription: 'The stale voice hold sweep is failing to settle credit holds',
    comparisonOperator: 'GreaterThanThreshold',
    evaluationPeriods: 3,
    datapointsToAlarm: 2,
    metricName: VOICE_METRICS.HoldSweepFailed,
    namespace: VOICE_NAMESPACE,
    period: 300, // 5 minutes
    statistic: 'Sum',
    threshold: 0,
    treatMissingData: 'notBreaching',
    dimensions: { Stage: $app.stage },
    alarmActions: [dlqAlarmTopic.arn],
    tags: {
      Application: 'Voice',
      Severity: 'High',
    },
  });

  /**
   * Alarm: Stale voice hold sweep Lambda errors
   *
   * A timeout, OOM or init crash never reaches the handler's emit, so it shows up here and nowhere
   * else. A run that throws also counts in voiceHoldSweepFailures. Same 2-of-3 rule as that alarm.
   */
  // The sweep cron only exists on scheduled stages; an ENABLE_MONITORING preview has no Lambda to watch.
  if (voiceHoldSweepCron) {
    new aws.cloudwatch.MetricAlarm('voiceHoldSweepLambdaErrors', {
      name: `${$app.name}-${$app.stage}-voice-hold-sweep-lambda-errors`,
      alarmDescription: 'The stale voice hold sweep Lambda is erroring (timeout, OOM or crash)',
      comparisonOperator: 'GreaterThanThreshold',
      evaluationPeriods: 3,
      datapointsToAlarm: 2,
      metricName: 'Errors',
      namespace: 'AWS/Lambda',
      period: 300,
      statistic: 'Sum',
      threshold: 0,
      treatMissingData: 'notBreaching',
      dimensions: { FunctionName: voiceHoldSweepCron.nodes.function.name },
      alarmActions: [dlqAlarmTopic.arn],
      tags: {
        Application: 'Voice',
        Severity: 'High',
      },
    });
  }

  /**
   * Alarm: Voice plan minutes over the warning threshold
   *
   * The cycle's agent minutes reached `elevenLabsMinutesWarnPercent` of `elevenLabsPlanAgentMinutes`.
   * The sweep emits a 0/1 flag computed against those admin settings, so the threshold follows the
   * settings (and the plan) without a deploy. Time to buy minutes or move the plan up.
   *
   * Metric emitted by: apps/workers/src/cron/voiceHoldSweep.ts -> publishVoicePlanMetrics.
   */
  new aws.cloudwatch.MetricAlarm('voicePlanMinutesWarning', {
    name: `${$app.name}-${$app.stage}-voice-plan-minutes-warning`,
    alarmDescription: "Voice has used the warning share of the voice plan's agent minutes this cycle",
    comparisonOperator: 'GreaterThanThreshold',
    evaluationPeriods: 1,
    metricName: VOICE_METRICS.PlanMinutesOverWarn,
    namespace: VOICE_NAMESPACE,
    period: 300, // 5 minutes, one sweep run
    statistic: 'Maximum',
    threshold: 0,
    treatMissingData: 'notBreaching',
    dimensions: { Stage: $app.stage },
    alarmActions: [dlqAlarmTopic.arn],
    tags: {
      Application: 'Voice',
      Severity: 'Medium',
    },
  });

  /**
   * Alarm: Free voice paused for the rest of the plan cycle
   *
   * The cycle's agent minutes reached `elevenLabsFreeTierPausePercent` of the plan, so both voice
   * session routes now refuse free accounts (voice_free_paused). Paid users still call, and once the
   * plan runs out the provider blocks them too, hence High.
   *
   * Metric emitted by: apps/workers/src/cron/voiceHoldSweep.ts -> publishVoicePlanMetrics.
   */
  new aws.cloudwatch.MetricAlarm('voiceFreeTierPaused', {
    name: `${$app.name}-${$app.stage}-voice-free-tier-paused`,
    alarmDescription: "Free voice is paused: the voice plan's agent minutes reached the pause share this cycle",
    comparisonOperator: 'GreaterThanThreshold',
    evaluationPeriods: 1,
    metricName: VOICE_METRICS.FreeVoicePaused,
    namespace: VOICE_NAMESPACE,
    period: 300, // 5 minutes, one sweep run
    statistic: 'Maximum',
    threshold: 0,
    treatMissingData: 'notBreaching',
    dimensions: { Stage: $app.stage },
    alarmActions: [dlqAlarmTopic.arn],
    tags: {
      Application: 'Voice',
      Severity: 'High',
    },
  });

  /**
   * The brief schedule reconciler throws when any due user failed to start, and a timeout or crash lands
   * here too. Only on scheduled stages, where the cron exists.
   */
  if (briefScheduleReconcileCron) {
    new aws.cloudwatch.MetricAlarm('briefScheduleReconcileLambdaErrors', {
      name: `${$app.name}-${$app.stage}-brief-schedule-reconcile-lambda-errors`,
      alarmDescription: 'The scheduled brief reconciler Lambda is erroring (start failures, timeout, OOM or crash)',
      comparisonOperator: 'GreaterThanThreshold',
      evaluationPeriods: 3,
      datapointsToAlarm: 2,
      metricName: 'Errors',
      namespace: 'AWS/Lambda',
      period: 300,
      statistic: 'Sum',
      threshold: 0,
      treatMissingData: 'notBreaching',
      dimensions: { FunctionName: briefScheduleReconcileCron.nodes.function.name },
      alarmActions: [dlqAlarmTopic.arn],
      tags: {
        Application: 'Briefs',
        Severity: 'High',
      },
    });
  }

  // Personas outlive their expiry if this sweep stops running, so any error pages.
  if (personaExpirySweepCron) {
    new aws.cloudwatch.MetricAlarm('personaExpirySweepLambdaErrors', {
      name: `${$app.name}-${$app.stage}-persona-expiry-sweep-lambda-errors`,
      alarmDescription: 'The test persona expiry sweep Lambda is erroring (timeout, OOM or crash)',
      comparisonOperator: 'GreaterThanThreshold',
      evaluationPeriods: 1,
      metricName: 'Errors',
      namespace: 'AWS/Lambda',
      period: 3600,
      statistic: 'Sum',
      threshold: 0,
      treatMissingData: 'notBreaching',
      dimensions: { FunctionName: personaExpirySweepCron.nodes.function.name },
      alarmActions: [dlqAlarmTopic.arn],
      tags: {
        Application: 'Auth',
        Severity: 'High',
      },
    });
  }

  /**
   * Alarm: Account deletion nearing the erasure deadline
   *
   * Pages when any deletion request 25 days old or more is still open. The daily sweep emits the count
   * every run, so a healthy day is a 0 datapoint. The period is two days because one datapoint a day
   * can land minutes off the window edge, and FILL(m, 1) turns a window with no datapoint into a breach:
   * a stopped sweep must page, and CloudWatch can otherwise reuse an older healthy datapoint. The same
   * window means a cleared request keeps the alarm in ALARM for up to about two days. A newly created
   * alarm also pages once until the first sweep run emits.
   *
   * Metric emitted by: apps/workers/src/cron/accountDeletionSweep.ts
   * Namespace: Lumina5/AccountDeletion / OverdueDeletionRequests
   * Runbook: infra/account-deletion-deadline-alarm.md
   */
  // The sweep only exists on scheduled stages; an ENABLE_MONITORING preview has no sweep to emit.
  if (accountDeletionSweep) {
    new aws.cloudwatch.MetricAlarm('accountDeletionDeadline', {
      name: `${$app.name}-${$app.stage}-account-deletion-deadline`,
      alarmDescription:
        'An account deletion request is 25+ days old and still open, or the sweep has stopped reporting. See infra/account-deletion-deadline-alarm.md',
      comparisonOperator: 'GreaterThanThreshold',
      evaluationPeriods: 1,
      threshold: 0,
      metricQueries: [
        {
          id: 'm',
          returnData: false,
          metric: {
            metricName: 'OverdueDeletionRequests',
            namespace: 'Lumina5/AccountDeletion',
            period: 172800, // 2 days
            stat: 'Maximum',
            dimensions: { Stage: $app.stage },
          },
        },
        { id: 'e', returnData: true, label: 'Overdue deletion requests', expression: 'FILL(m, 1)' },
      ],
      treatMissingData: 'breaching',
      alarmActions: [dlqAlarmTopic.arn],
      tags: {
        Application: 'AccountDeletion',
        Severity: 'High',
      },
    });
  }

  /**
   * Alarm: Lake digest failures
   *
   * Pages when a daily run could not deliver for any user (a failed mail, read or progress write).
   * The run counts failures and carries on, so the metric is the signal. A day with no datapoint
   * (flag off, or the run did not start) is not a breach; a run that dies outright reaches the DLQ.
   *
   * Metric emitted by: apps/workers/src/cron/lakeDigest.ts
   * Namespace: Lumina5/LakeDigest / Failed
   */
  if (lakeDigest) {
    new aws.cloudwatch.MetricAlarm('lakeDigestFailures', {
      name: `${$app.name}-${$app.stage}-lake-digest-failures`,
      alarmDescription: 'The daily lake digest failed for at least one user. Check the lakeDigest function logs.',
      comparisonOperator: 'GreaterThanThreshold',
      evaluationPeriods: 1,
      metricName: 'Failed',
      namespace: 'Lumina5/LakeDigest',
      period: 86400,
      statistic: 'Sum',
      threshold: 0,
      treatMissingData: 'notBreaching',
      dimensions: { Stage: $app.stage },
      alarmActions: [dlqAlarmTopic.arn],
      tags: {
        Application: 'DataLakes',
        Severity: 'Medium',
      },
    });
  }

  /**
   * Alarm: Spend monitor heartbeat
   *
   * The 5-minute cron is the only thing that rolls up and evaluates credit spend, so a silent stop
   * means spikes go unreported. No invocations for 3 consecutive periods (15 minutes) breaches;
   * missing data counts as breaching because a stopped schedule publishes no datapoints at all.
   */
  // The cron only exists on scheduled stages; an ENABLE_MONITORING preview has no Lambda to watch.
  if (spendMonitor) {
    new aws.cloudwatch.MetricAlarm('spendMonitorHeartbeat', {
      name: `${$app.name}-${$app.stage}-spend-monitor-heartbeat`,
      alarmDescription: 'The spend monitor cron has not run for 15 minutes; credit spend alerting is stalled',
      comparisonOperator: 'LessThanThreshold',
      evaluationPeriods: 3,
      metricName: 'Invocations',
      namespace: 'AWS/Lambda',
      period: 300,
      statistic: 'Sum',
      threshold: 1,
      treatMissingData: 'breaching',
      dimensions: { FunctionName: spendMonitor.nodes.function.name },
      alarmActions: [dlqAlarmTopic.arn],
      tags: {
        Application: 'SpendMonitor',
        Severity: 'High',
      },
    });

    // A failed invocation still counts as an Invocation, so the heartbeat stays green while every run
    // throws (missing thresholds, DB or rollup errors). Three failing runs in a row filters a one-off retry.
    new aws.cloudwatch.MetricAlarm('spendMonitorLambdaErrors', {
      name: `${$app.name}-${$app.stage}-spend-monitor-lambda-errors`,
      alarmDescription: 'The spend monitor cron is erroring; credit spend alerting is stalled',
      comparisonOperator: 'GreaterThanOrEqualToThreshold',
      evaluationPeriods: 3,
      metricName: 'Errors',
      namespace: 'AWS/Lambda',
      period: 300, // 5 minutes, the run cadence
      statistic: 'Sum',
      threshold: 1,
      treatMissingData: 'notBreaching',
      dimensions: { FunctionName: spendMonitor.nodes.function.name },
      alarmActions: [dlqAlarmTopic.arn],
      tags: {
        Application: 'SpendMonitor',
        Severity: 'High',
      },
    });
  }

  /**
   * Alarm: Session Reuse Revoked Burst
   *
   * Fires when 3 or more sessions are revoked for refresh-token reuse within an hour. A single
   * revocation is already contained by the revoke itself (whoever holds the stale token is signed
   * out), and on production most single events have been benign: a second client on the user's
   * own network holding a stale cookie, at a baseline of roughly one every three days. A burst is
   * the signal worth a page - a client regression stranding tokens at scale, or tokens taken in
   * bulk. Individual events stay queryable without paging: the metric, the
   * `[auth] session_reuse_revoked` log line (user, request IP vs issuing IP, user agent, idle time)
   * and the UserAuthAuditLog row.
   *
   * Metric emitted by: server/utils/authAudit.ts -> recordSessionReuseRevoked()
   * Namespace: Lumina5/AuthSecurity / SessionReuseRevoked
   */
  new aws.cloudwatch.MetricAlarm('sessionReuseRevokedBurst', {
    name: `${$app.name}-${$app.stage}-session-reuse-revoked-burst`,
    alarmDescription:
      'Burst of refresh-token reuse revocations (>=3 in 1h) - possible bulk token theft or a client regression stranding tokens',
    comparisonOperator: 'GreaterThanOrEqualToThreshold',
    evaluationPeriods: 1,
    metricName: 'SessionReuseRevoked',
    namespace: 'Lumina5/AuthSecurity',
    period: 3600, // 1 hour
    statistic: 'Sum',
    threshold: 3,
    treatMissingData: 'notBreaching',
    alarmActions: [dlqAlarmTopic.arn],
    tags: {
      Application: 'Auth',
      Severity: 'Critical',
    },
  });

  /**
   * Alarm: Session Recovered High Rate
   *
   * Fires when more than 10 benign token-reuse recoveries occur in a 30-minute window.
   * A small number is normal (lost-response retries on transient network failures); a
   * sustained spike may indicate a misconfigured client replaying stale tokens or a
   * broader connectivity issue draining the recovery allowance.
   *
   * Metric emitted by: server/utils/authAudit.ts -> recordSessionRecovered()
   * Namespace: Lumina5/AuthSecurity / SessionRecovered
   */
  new aws.cloudwatch.MetricAlarm('sessionRecoveredHighRate', {
    name: `${$app.name}-${$app.stage}-session-recovered-high-rate`,
    alarmDescription: 'Unusually high benign session-recovery rate (>10 in 30 min) - possible client misconfiguration',
    comparisonOperator: 'GreaterThanThreshold',
    evaluationPeriods: 1,
    metricName: 'SessionRecovered',
    namespace: 'Lumina5/AuthSecurity',
    period: 1800, // 30 minutes
    statistic: 'Sum',
    threshold: 10,
    treatMissingData: 'notBreaching',
    alarmActions: [dlqAlarmTopic.arn],
    tags: {
      Application: 'Auth',
      Severity: 'Warning',
    },
  });
}
