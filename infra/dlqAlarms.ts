/**
 * DLQ Health Monitoring - Alarms and Dashboard
 *
 * Unified monitoring for registered dead-letter queues across the application.
 * Uses a single shared SNS topic for all DLQ alarm notifications.
 *
 * Default alarm thresholds (per-queue overrides available via DlqDescriptor):
 * - Message count: sustained activity detection — must breach threshold (> 0)
 *   for 3 consecutive 60s evaluation periods (3 min) before firing
 * - Message age: any message older than 1 hour (3600s) triggers alarm
 *   (single evaluation period — the 1hr threshold already provides built-in delay)
 * - Missing data: 'ignore', which holds the current state, so a range with no SQS datapoint
 *   cannot resolve a firing alarm to OK and re-page on the next point. The age alarms score
 *   IF(visible > 0, age, 0) because SQS stops publishing the age metric on an empty queue;
 *   the known residuals are documented at the age alarms below.
 *
 * Stage-gated: Only deployed to the `production` stage.
 * Set ENABLE_MONITORING=true to opt in for other stages.
 */

import { secrets } from './secrets';
import { lambdaVpc } from './vpc';
import { dlqAlarmHandlerDlq } from './dlqAlarmHandlerDeadLetter';
import { alarmSlackMentionFunctionArgs } from './alarmSlackMention';
import { llmSpendLogSources } from './llmSpendLogGroups';
import { businessMetricAlertsDLQ } from './businessMetricAlerts';
import { sideAppHealthAlertsDLQ } from './sideAppHealthAlerts';
import { statusTickDLQ } from './statusPage';
import { integrationHealthCheckDeadLetter } from './integrationHealthCheckDeadLetter';
import { DEFAULT_LAMBDA_ENVIRONMENT } from './constants';
import {
  fabFileVectorizeQueueDLQ,
  fabFileChunkQueueDLQ,
  fabFileModerationDLQ,
  imageGenerationDLQ,
  imageEditDLQ,
  generationCallbackQueueDLQ,
  researchEngineQueueDLQ,
  whatsNewGenerationQueueDLQ,
  notebookCurationQueueDLQ,
  agentProactiveMessageQueueDLQ,
  githubWebhookQueueDLQ,
  webhookDeliveryQueueDLQ,
  slackExportQueueDLQ,
  callableFunctionCallQueueDLQ,
  questExportQueueDLQ,
  accountDataExportQueueDLQ,
  accountErasureQueueDLQ,
  publishThumbnailQueueDLQ,
  generatedMediaPurgeQueueDLQ,
  dataLakeCleanupQueueDLQ,
  dataLakeTaxonomyQueueDLQ,
  dataLakeResearchQueueDLQ,
  lakeMemoryQueueDLQ,
  riskEvidenceQueueDLQ,
  lakeInconsistencyModelQueueDLQ,
  driveLakeIngestQueueDLQ,
  driveDisconnectPurgeQueueDLQ,
  githubLakeIngestQueueDLQ,
  githubLakeRevokeQueueDLQ,
  generationJobDLQ,
  renderJobDLQ,
  tavernHeartbeatQueueDLQ,
  deepAgentWakeQueueDLQ,
  sreFixQueueDLQ,
  sreJobQueueDLQ,
  overwatchAnalyticsQueueDLQ,
  overwatchAnalyticsEmitDLQ,
  agentContinuationQueueDLQ,
  bobRunQueueDLQ,
  libreoncologyAudioRenderQueueDLQ,
  contributedQueues,
} from './queues';
import {
  telemetryAlertDeadLetter,
  moderationAlertsDeadLetter,
  sessionEnrichmentDeadLetter,
  billingEventsDeadLetter,
  emailEventsDeadLetter,
  pushEventsDeadLetter,
  notebookEventsDeadLetter,
  completionEventsDeadLetter,
} from './eventBus';
import { emailIngestionQueueDLQ, emailAnalysisQueueDLQ } from './emailIngestion';
import { emailBatchQueueDLQ, emailJobQueueDLQ } from './emailMarketing';
import { sesFeedbackQueueDLQ } from './sesFeedback';
import {
  isMonitoredStage as _isMonitoredStage,
  bindDlqAlarmDimensions,
  buildDlqAgeMetricQueries,
  buildDlqAlarmSpecs,
} from '@bike4mind/infra';
import type { InspectableDlqDescriptor } from '@bike4mind/infra';
import { youngAccountSpendAlertDeadLetter } from './youngAccountSpendAlertDeadLetter';
import { apiProbeDetectorDeadLetter } from './apiProbeDetectorDeadLetter';
import { detectionClearCaseDigestDeadLetter } from './detectionClearCaseDigestDeadLetter';
import { spendMonitorDeadLetter } from './spendMonitorDeadLetter';
import { signupGrantHeldReleaseDeadLetter } from './signupGrantHeldReleaseDeadLetter';
import { torExitRefreshDeadLetter } from './torExitRefreshDeadLetter';
import { temporarySettingsSweepDeadLetter } from './temporarySettingsSweepDeadLetter';
import { accountDeletionSweepDeadLetter } from './accountDeletionSweepDeadLetter';
import { lakeDigestDeadLetter } from './lakeDigestDeadLetter';
import { organizationRetentionDeadLetter } from './organizationRetention';
import { dataRetentionEnforcementDeadLetter } from './dataRetentionEnforcement';
import { revenueSnapshotDeadLetter } from './revenueSnapshotDeadLetter';
import { paymentReviewSyncDeadLetter } from './paymentReviewSyncDeadLetter';
import { subscriptionReconciliationDeadLetter } from './subscriptionReconciliationDeadLetter';
import { imageModerationReviewSweepDeadLetter } from './imageModerationReviewSweepDeadLetter';
import { feedbackEscalationSweepDeadLetter } from './feedbackEscalationSweepDeadLetter';
import { dlqTriageSweepDeadLetter } from './dlqTriageSweepDeadLetter';
import { dlqTriageEvidencePermissions, dlqTriagePermissions, dlqTriageRoleNames } from './dlqTriagePermissions';
import { refusedRequestRuleName, type RefusedRequestRuleKind } from './refusedRequestRules';
import { callableFunctionRuntime, createCallableFunctionRuntimeAlarms } from './callableFunctionRuntime';
import { serviceHealthAlarmTopic } from './serviceHealthAlarms';

const MONITORED_STAGES = ['production'] as const;
const isMonitoredStage = _isMonitoredStage($app.stage, MONITORED_STAGES, process.env.ENABLE_MONITORING);

/**
 * Shared SNS topic for all DLQ alarm notifications.
 * Subscribe once to receive the fleet's DLQ alerts.
 */
export const dlqAlarmTopic = isMonitoredStage ? new sst.aws.SnsTopic('DlqAlarmTopic') : undefined;

// Here, not beside the runtime: the runtime's callers in infra/queues.ts import it, and this module imports queues.
if (dlqAlarmTopic && callableFunctionRuntime) {
  createCallableFunctionRuntimeAlarms(callableFunctionRuntime, dlqAlarmTopic);
}

/**
 * Email-only topic (OPS_ALERT_EMAIL) that does not depend on the Slack forwarding Lambda. An email
 * subscription delivers nothing until someone confirms it, so no alarm may route here alone; see
 * infra/__tests__/alarmRouting.test.ts.
 */
export const oobAlarmTopic = isMonitoredStage ? new sst.aws.SnsTopic('OobAlarmTopic') : undefined;

/**
 * Wire DLQ alarm SNS topic → Slack.
 * Every state change an alarm publishes is forwarded; the relay (apps/workers/src/events/dlqAlarmToSlack.ts)
 * decides which ones post.
 */
if (isMonitoredStage && dlqAlarmHandlerDlq) {
  const alarmHandlerDescriptor = {
    label: 'alarm-handler',
    displayName: 'DLQ Alarm Handler',
    application: 'AlarmPipeline',
  };
  // A new caller reaching the refused-request threshold while another holds that alarm active causes
  // no state change, so the relay rechecks an active alarm on this schedule. The new-account spend
  // alarms are rechecked on it too, for an account that keeps spending more while one stays active.
  const refusedRequestRecheck = new aws.cloudwatch.EventRule('RefusedRequestRecheckSchedule', {
    scheduleExpression: 'rate(5 minutes)',
  });
  // Policy not captured — SST's subscribe() has no dependsOn surface, so explicit sequencing
  // isn't achievable here. SNS validates DLQ permissions lazily on first SendMessage, not at
  // subscribe time, so convergence order is safe in practice.
  new aws.sqs.QueuePolicy('DlqAlarmHandlerDlqPolicy', {
    queueUrl: dlqAlarmHandlerDlq.url,
    policy: $util
      .all([dlqAlarmHandlerDlq.arn, dlqAlarmTopic!.arn, refusedRequestRecheck.arn])
      .apply(([dlqArn, topicArn, recheckRuleArn]) =>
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
            {
              Effect: 'Allow',
              Principal: { Service: 'events.amazonaws.com' },
              Action: 'sqs:SendMessage',
              Resource: dlqArn,
              Condition: { ArnEquals: { 'aws:SourceArn': recheckRuleArn } },
            },
          ],
        })
      ),
  });

  const mentionArgs = alarmSlackMentionFunctionArgs();
  // The young-account spend alarms list the accounts behind a breach by querying the log groups
  // their metric is filtered from (apps/workers/src/events/youngAccountSpendDetail.ts).
  // A log group arn drops the API's trailing stream wildcard, so the policy names both forms.
  const spendLogSources = llmSpendLogSources();
  const spendLogGroupNames = spendLogSources.map(source => source.logGroupName);
  const spendLogGroupArns = spendLogSources.flatMap(({ logGroupName }) => {
    const arn = aws.cloudwatch.getLogGroupOutput({ name: logGroupName }).arn;
    return [arn, $interpolate`${arn}:*`];
  });
  // The refused-request burst alarm names its top IPs and paths from the rules it is built on
  // (apps/workers/src/events/refusedRequestBurstDetail.ts, infra/refusedRequestAlarms.ts).
  const refusedRequestRules: Record<RefusedRequestRuleKind, string> = {
    'by-ip': refusedRequestRuleName($app.name, $app.stage, 'by-ip'),
    'by-ip-path': refusedRequestRuleName($app.name, $app.stage, 'by-ip-path'),
  };
  const refusedRequestRuleArns = $util
    .all([aws.getPartitionOutput().partition, aws.getRegionOutput().name, aws.getCallerIdentityOutput().accountId])
    .apply(([partition, region, accountId]) =>
      Object.values(refusedRequestRules).map(
        name => `arn:${partition}:cloudwatch:${region}:${accountId}:insight-rule/${name}`
      )
    );
  const triageSubscription = dlqAlarmTopic!.subscribe(
    {
      vpc: lambdaVpc,
      handler: 'apps/workers/src/events/dlqAlarmToSlack.handler',
      link: [
        secrets.SLACK_ERROR_REPORTING_WEBHOOK_URL,
        secrets.SLACK_ALARMS_WEBHOOK_URL,
        secrets.SLACK_COST_ALARMS_WEBHOOK_URL,
        secrets.MONGODB_URI,
      ],
      // Room for the Logs Insights query (25 s budget) ahead of the Slack post.
      timeout: '60 seconds',
      environment: {
        ...DEFAULT_LAMBDA_ENVIRONMENT,
        ...mentionArgs.environment,
        LLM_SPEND_LOG_GROUPS: $util.all(spendLogGroupNames).apply(names => names.join(',')),
        REFUSED_REQUEST_IP_RULE: refusedRequestRules['by-ip'],
        REFUSED_REQUEST_IP_PATH_RULE: refusedRequestRules['by-ip-path'],
      },
      permissions: [
        ...mentionArgs.permissions,
        { actions: ['cloudwatch:DescribeAlarms'], resources: ['*'] },
        { actions: ['sqs:SendMessage'], resources: [dlqAlarmHandlerDlq.arn] },
        dlqTriagePermissions(),
        ...dlqTriageEvidencePermissions(),
        { actions: ['logs:StartQuery'], resources: spendLogGroupArns },
        { actions: ['logs:GetQueryResults', 'logs:StopQuery'], resources: ['*'] },
        { actions: ['cloudwatch:GetInsightRuleReport'], resources: refusedRequestRuleArns },
      ],
      // The subscription and rule targets cover delivery only; this keeps a run that failed its retries.
      transform: { function: { deadLetterConfig: { targetArn: dlqAlarmHandlerDlq.arn } } },
    },
    {
      transform: {
        subscription: {
          redrivePolicy: dlqAlarmHandlerDlq.arn.apply(arn => JSON.stringify({ deadLetterTargetArn: arn })),
        },
      },
    }
  );

  new aws.lambda.Permission('RefusedRequestRecheckPermission', {
    action: 'lambda:InvokeFunction',
    function: triageSubscription.apply(subscription => subscription.nodes.function.name),
    principal: 'events.amazonaws.com',
    sourceArn: refusedRequestRecheck.arn,
  });
  new aws.cloudwatch.EventTarget('RefusedRequestRecheckTarget', {
    rule: refusedRequestRecheck.name,
    arn: triageSubscription.apply(subscription => subscription.nodes.function.arn),
    // Must match RefusedRequestRecheckEvent in apps/workers/src/events/refusedRequestRecheck.ts.
    input: JSON.stringify({ recheck: 'refused-request-burst' }),
    deadLetterConfig: { arn: dlqAlarmHandlerDlq.arn },
    // The next run makes the same check, so an old one is not worth delivering.
    retryPolicy: { maximumEventAgeInSeconds: 300, maximumRetryAttempts: 1 },
  });
  new aws.cloudwatch.EventTarget('NewAccountSpendRecheckTarget', {
    rule: refusedRequestRecheck.name,
    arn: triageSubscription.apply(subscription => subscription.nodes.function.arn),
    // Must match NewAccountSpendRecheckEvent in apps/workers/src/events/newAccountSpendRecheck.ts.
    input: JSON.stringify({ recheck: 'new-account-spend' }),
    deadLetterConfig: { arn: dlqAlarmHandlerDlq.arn },
    retryPolicy: { maximumEventAgeInSeconds: 300, maximumRetryAttempts: 1 },
  });

  dlqTriageRoleNames.push(triageSubscription.apply(subscription => subscription.nodes.function.nodes.role.name));

  // Out-of-band alarms for DlqAlarmHandlerDlq itself.
  // Cannot route to dlqAlarmTopic -- that would loop into the same failing Lambda. They route to
  // two paths that do not run that Lambda: the service-health topic (its own Slack relay Lambda
  // with its own DLQ) and a dedicated topic with a direct email subscription, which still works
  // when both Lambdas or the Slack webhook are down.
  if (!serviceHealthAlarmTopic) {
    throw new Error('the alarm-handler DLQ alarms require serviceHealthAlarmTopic');
  }
  // NOTE: after the first deploy, check your inbox for an SNS confirmation email and click
  // the link -- subscriptions stay in PendingConfirmation and deliver nothing until confirmed.
  if (process.env.OPS_ALERT_EMAIL) {
    // retainOnDelete: the AWS provider cannot destroy a PendingConfirmation subscription.
    // If OPS_ALERT_EMAIL is unset on a later deploy before the confirmation link is clicked,
    // retain the resource in AWS rather than leaving a dangling subscription outside state.
    // Note: rotating OPS_ALERT_EMAIL is a replace (endpoint is force-new), so the old
    // subscription is retained rather than unsubscribed -- manually unsubscribe the old
    // endpoint from the SNS console after any address change.
    // Renamed from OobAlarmTopicEmailSub so the next deploy creates a fresh subscription and sends a
    // new confirmation email; the old one is retained (retainOnDelete) rather than unsubscribed.
    new aws.sns.TopicSubscription(
      'OobAlarmTopicEmailSubscription',
      {
        topic: oobAlarmTopic!.arn,
        protocol: 'email',
        endpoint: process.env.OPS_ALERT_EMAIL,
      },
      { retainOnDelete: true }
    );
  } else if ($app.stage === 'production') {
    throw new Error(
      'OPS_ALERT_EMAIL is unset on production. OobAlarmTopic would have no subscriber, leaving the ' +
        'alarm-relay DLQ alarms without their out-of-band path. Set OPS_ALERT_EMAIL in the deploy pipeline variables.'
    );
  } else {
    console.warn(
      `[WARN] OPS_ALERT_EMAIL is unset on stage '${$app.stage}'. ` +
        `OobAlarmTopic will be created with no subscriber -- DlqAlarmHandlerDlq alarms ` +
        `reach Slack only through ServiceHealthAlarmTopic. Set OPS_ALERT_EMAIL in the deploy pipeline variables.`
    );
  }

  // Message-count alarm: any message in the DLQ means the Slack Lambda is failing.
  // evaluationPeriods: 1 is intentional -- any DLQ message here is an immediate failure
  // signal, not transient noise, so a single breaching period is the right sensitivity.
  new aws.cloudwatch.MetricAlarm('DlqAlarmHandlerDlqMessages', {
    name: `${$app.name}-${$app.stage}-dlq-alarm-handler-dlq-messages`,
    alarmDescription:
      'DlqAlarmHandlerDlq has messages -- the alarm-to-Slack Lambda is failing; check SLACK_ALARMS_WEBHOOK_URL, SLACK_ERROR_REPORTING_WEBHOOK_URL and Lambda errors.',
    comparisonOperator: 'GreaterThanThreshold',
    evaluationPeriods: 1,
    metricName: 'ApproximateNumberOfMessagesVisible',
    namespace: 'AWS/SQS',
    period: 60,
    statistic: 'Maximum',
    threshold: 0,
    treatMissingData: 'ignore',
    dimensions: { QueueName: dlqAlarmHandlerDlq.name },
    alarmActions: [serviceHealthAlarmTopic.arn, oobAlarmTopic!.arn],
    tags: { Application: alarmHandlerDescriptor.application, Severity: 'Critical', MonitoringType: 'DLQ' },
  });

  // Age alarm: same 1-hour threshold as the standard DLQ fleet. period is 60s (vs fleet
  // 300s) to match the message-count alarm above and keep both alarms on the same cadence.
  new aws.cloudwatch.MetricAlarm('DlqAlarmHandlerDlqAge', {
    name: `${$app.name}-${$app.stage}-dlq-alarm-handler-dlq-age`,
    alarmDescription:
      'DlqAlarmHandlerDlq oldest message exceeds 1 hour -- the alarm-to-Slack Lambda has been failing for an extended period.',
    comparisonOperator: 'GreaterThanThreshold',
    evaluationPeriods: 1,
    threshold: 3600,
    treatMissingData: 'ignore',
    // Same IF(visible > 0, age, 0) metric math as the fleet age alarms; see
    // b4m-core/infra/src/dlqAlarmSpecs.ts for why and its residuals.
    metricQueries: buildDlqAgeMetricQueries(60, { QueueName: dlqAlarmHandlerDlq.name }),
    alarmActions: [serviceHealthAlarmTopic.arn, oobAlarmTopic!.arn],
    tags: { Application: alarmHandlerDescriptor.application, Severity: 'High', MonitoringType: 'DLQ' },
  });
}

type InfraDlqDescriptor = InspectableDlqDescriptor & {
  /** The sst.aws.Queue resource for this DLQ */
  queue: sst.aws.Queue;
  /** Override message count alarm evaluation periods (default: 3) */
  messageEvalPeriods?: number;
  /** Override message count alarm threshold (default: 0) */
  messageThreshold?: number;
  /** Override message age alarm threshold in seconds (default: 3600) */
  ageThreshold?: number;
};

// ⚠️  SYNC WARNING: When adding/removing a DLQ here, also update
// DLQ_REGISTRY in packages/server-utils/src/utils/dlqRegistry.ts to keep the admin replay UI in sync.
// Drift is caught automatically by dlqRegistrySync.test.ts.
const DLQ_DESCRIPTORS: InfraDlqDescriptor[] = [
  // queues.ts DLQs
  {
    label: 'fab-file-vectorize',
    displayName: 'FabFile Vectorize',
    application: 'FabFileProcessing',
    sourceQueue: 'fabFileVectorizeQueue',
    queue: fabFileVectorizeQueueDLQ,
  },
  {
    label: 'fab-file-chunk',
    displayName: 'FabFile Chunk',
    application: 'FabFileProcessing',
    sourceQueue: 'fabFileChunkQueue',
    queue: fabFileChunkQueueDLQ,
  },
  {
    label: 'image-generation',
    displayName: 'Image Generation',
    application: 'ImageGeneration',
    sourceQueue: 'imageGenerationQueue',
    queue: imageGenerationDLQ,
  },
  {
    label: 'image-edit',
    displayName: 'Image Edit',
    application: 'ImageGeneration',
    sourceQueue: 'imageEditQueue',
    queue: imageEditDLQ,
  },
  {
    label: 'generation-callback',
    displayName: 'Generation Callback',
    application: 'ImageGeneration',
    sourceQueue: 'generationCallbackQueue',
    queue: generationCallbackQueueDLQ,
  },
  {
    label: 'research-engine',
    displayName: 'Research Engine',
    application: 'ResearchEngine',
    sourceQueue: 'researchEngineQueue',
    queue: researchEngineQueueDLQ,
  },
  {
    label: 'release-notes',
    displayName: 'Release Notes and Highlights',
    application: 'ReleaseNotes',
    sourceQueue: 'whatsNewGenerationQueue',
    queue: whatsNewGenerationQueueDLQ,
  },
  {
    label: 'notebook-curation',
    displayName: 'Notebook Curation',
    application: 'NotebookCuration',
    sourceQueue: 'notebookCurationQueue',
    queue: notebookCurationQueueDLQ,
  },
  {
    label: 'agent-proactive-message',
    displayName: 'Agent Proactive Message',
    application: 'AgentMessaging',
    sourceQueue: 'agentProactiveMessageQueue',
    queue: agentProactiveMessageQueueDLQ,
  },
  {
    label: 'github-webhook',
    displayName: 'GitHub Webhook',
    application: 'GitHubWebhooks',
    sourceQueue: 'githubWebhookQueue',
    queue: githubWebhookQueueDLQ,
  },
  {
    label: 'webhook-delivery',
    displayName: 'Webhook Delivery',
    application: 'WebhookDelivery',
    sourceQueue: 'webhookDeliveryQueue',
    queue: webhookDeliveryQueueDLQ,
  },
  {
    label: 'slack-export',
    displayName: 'Slack Export',
    application: 'SlackExport',
    sourceQueue: 'slackExportQueue',
    queue: slackExportQueueDLQ,
  },
  {
    label: 'callable-function-call',
    displayName: 'Callable Function Call',
    application: 'CallableFunctionCall',
    sourceQueue: 'callableFunctionCallQueue',
    queue: callableFunctionCallQueueDLQ,
  },
  {
    label: 'quest-export',
    displayName: 'Quest Export',
    application: 'QuestExport',
    sourceQueue: 'questExportQueue',
    queue: questExportQueueDLQ,
  },
  {
    label: 'account-data-export',
    displayName: 'Account Data Export',
    application: 'AccountDataExport',
    sourceQueue: 'accountDataExportQueue',
    queue: accountDataExportQueueDLQ,
  },
  {
    label: 'account-erasure',
    displayName: 'Account Erasure',
    application: 'AccountErasure',
    sourceQueue: 'accountErasureQueue',
    queue: accountErasureQueueDLQ,
  },
  {
    label: 'data-lake-cleanup',
    displayName: 'Data Lake Cleanup',
    application: 'DataLakeManagement',
    sourceQueue: 'dataLakeCleanupQueue',
    queue: dataLakeCleanupQueueDLQ,
  },
  {
    label: 'data-lake-taxonomy',
    displayName: 'Data Lake Taxonomy Analysis',
    application: 'DataLakeManagement',
    sourceQueue: 'dataLakeTaxonomyQueue',
    queue: dataLakeTaxonomyQueueDLQ,
  },
  {
    label: 'data-lake-research',
    displayName: 'Data Lake Research Run',
    application: 'DataLakeManagement',
    sourceQueue: 'dataLakeResearchQueue',
    queue: dataLakeResearchQueueDLQ,
  },
  {
    label: 'lake-memory',
    displayName: 'Lake Memory Extraction',
    application: 'DataLakeManagement',
    sourceQueue: 'lakeMemoryQueue',
    queue: lakeMemoryQueueDLQ,
  },
  {
    label: 'risk-evidence',
    displayName: 'Account Risk Evidence',
    application: 'Signup',
    sourceQueue: 'riskEvidenceQueue',
    queue: riskEvidenceQueueDLQ,
  },
  {
    label: 'lake-inconsistency-model',
    displayName: 'Lake Model Inconsistency Detection',
    application: 'DataLakeManagement',
    sourceQueue: 'lakeInconsistencyModelQueue',
    queue: lakeInconsistencyModelQueueDLQ,
  },
  {
    label: 'drive-lake-ingest',
    displayName: 'Drive Lake Ingest',
    application: 'DataLakeManagement',
    sourceQueue: 'driveLakeIngestQueue',
    queue: driveLakeIngestQueueDLQ,
  },
  {
    label: 'drive-disconnect-purge',
    displayName: 'Drive Disconnect Purge',
    application: 'DataLakeManagement',
    sourceQueue: 'driveDisconnectPurgeQueue',
    queue: driveDisconnectPurgeQueueDLQ,
  },
  {
    label: 'github-lake-ingest',
    displayName: 'GitHub Lake Ingest',
    application: 'DataLakeManagement',
    sourceQueue: 'githubLakeIngestQueue',
    queue: githubLakeIngestQueueDLQ,
  },
  {
    label: 'github-lake-revoke',
    displayName: 'GitHub Lake Revoke',
    application: 'DataLakeManagement',
    sourceQueue: 'githubLakeRevokeQueue',
    queue: githubLakeRevokeQueueDLQ,
  },
  {
    label: 'publish-thumbnail',
    displayName: 'Published Artifact Thumbnail',
    application: 'PublishedArtifacts',
    sourceQueue: 'publishThumbnailQueue',
    queue: publishThumbnailQueueDLQ,
  },
  {
    label: 'generated-media-purge',
    displayName: 'Generated Media Purge',
    application: 'Notebooks',
    sourceQueue: 'generatedMediaPurgeQueue',
    queue: generatedMediaPurgeQueueDLQ,
  },
  {
    label: 'generation-job',
    displayName: 'Generation Job',
    application: 'GenerationJob',
    sourceQueue: 'generationJobQueue',
    queue: generationJobDLQ,
  },
  {
    label: 'render-job',
    displayName: 'Studio Render Job',
    application: 'GenerationJob',
    sourceQueue: 'renderJobQueue',
    queue: renderJobDLQ,
  },
  // SRE Agent DLQs
  {
    label: 'sre-fix',
    displayName: 'SRE Fix',
    application: 'SreAgent',
    sourceQueue: 'sreFixQueue',
    queue: sreFixQueueDLQ,
  },
  {
    label: 'sre-job',
    displayName: 'SRE Job',
    application: 'SreAgent',
    sourceQueue: 'sreJobQueue',
    queue: sreJobQueueDLQ,
  },
  // emailIngestion.ts DLQs
  {
    label: 'email-ingestion',
    displayName: 'Email Ingestion',
    application: 'EmailIngestion',
    sourceQueue: 'emailIngestionQueue',
    queue: emailIngestionQueueDLQ,
  },
  {
    label: 'email-analysis',
    displayName: 'Email Analysis',
    application: 'EmailIngestion',
    sourceQueue: 'emailAnalysisQueue',
    queue: emailAnalysisQueueDLQ,
  },
  // emailMarketing.ts DLQs
  {
    label: 'email-batch',
    displayName: 'Email Batch',
    application: 'EmailMarketing',
    sourceQueue: 'emailBatchQueue',
    queue: emailBatchQueueDLQ,
  },
  {
    label: 'email-job',
    displayName: 'Email Job',
    application: 'EmailMarketing',
    sourceQueue: 'emailJobQueue',
    queue: emailJobQueueDLQ,
  },
  // queues.ts - tavern
  {
    label: 'tavern-heartbeat',
    displayName: 'Tavern Heartbeat',
    application: 'TavernHeartbeat',
    sourceQueue: 'tavernHeartbeatQueue',
    queue: tavernHeartbeatQueueDLQ,
  },
  // queues.ts - deep agent
  {
    label: 'deep-agent-wake',
    displayName: 'Deep Agent Wake',
    application: 'DeepAgent',
    sourceQueue: 'deepAgentWakeQueue',
    queue: deepAgentWakeQueueDLQ,
  },
  // queues.ts - overwatch
  {
    label: 'overwatch-analytics',
    displayName: 'Overwatch Analytics',
    application: 'OverwatchAnalytics',
    sourceQueue: 'overwatchAnalyticsQueue',
    queue: overwatchAnalyticsQueueDLQ,
  },
  {
    label: 'overwatch-analytics-emit',
    displayName: 'Overwatch Analytics Emit',
    application: 'OverwatchAnalytics',
    sourceQueue: 'overwatchAnalyticsQueue',
    queue: overwatchAnalyticsEmitDLQ,
  },
  // queues.ts - agent executor
  {
    label: 'agent-continuation',
    displayName: 'Agent Continuation',
    application: 'AgentExecutor',
    sourceQueue: 'agentContinuationQueue',
    queue: agentContinuationQueueDLQ,
  },
  // queues.ts - Bob panel run (@bike4mind/premium-bob, issue #33 step B)
  {
    label: 'bob-run',
    displayName: 'Bob Panel Run',
    application: 'BobIntegration',
    sourceQueue: 'bobRunQueue',
    queue: bobRunQueueDLQ,
  },
  // queues.ts - LibreOncology mock-oral audio render (@bike4mind/premium-libreoncology)
  {
    label: 'libreoncology-audio-render',
    displayName: 'LibreOncology Audio Render',
    application: 'LibreOncologyIntegration',
    sourceQueue: 'libreoncologyAudioRenderQueue',
    queue: libreoncologyAudioRenderQueueDLQ,
  },
];

// Contributed pairs follow the core descriptors, so adding one appends dashboard widgets
// rather than moving the existing ones.
const ALARMED_DLQS: InfraDlqDescriptor[] = [
  ...DLQ_DESCRIPTORS,
  ...Object.values(contributedQueues).map(({ spec, dlq }) => ({
    label: spec.label,
    displayName: spec.displayName,
    application: spec.application,
    sourceQueue: spec.name,
    queue: dlq,
  })),
];

// --- Alarm creation ---

/**
 * Creates the standard pair of CloudWatch alarms (message count + message age) for a DLQ,
 * wired to the shared dlqAlarmTopic, including DLQs without an SQS replay destination.
 * `sourceQueue` is omitted: this function only alarms on the DLQ itself and never needs it.
 */
function createDlqAlarms(dlq: Omit<InfraDlqDescriptor, 'sourceQueue'>) {
  // Alarm names, thresholds, and tags come from the shared spec builder; only the
  // resource-bound pieces (queue dimensions, SNS actions) are wired here.
  const dimensions = { QueueName: dlq.queue.nodes.queue.name };
  for (const spec of buildDlqAlarmSpecs(dlq, { appName: $app.name, stage: $app.stage })) {
    new aws.cloudwatch.MetricAlarm(spec.resourceName, {
      ...spec.args,
      ...bindDlqAlarmDimensions(spec, dimensions),
      alarmActions: [dlqAlarmTopic!.arn],
      okActions: [dlqAlarmTopic!.arn],
    });
  }
}

if (isMonitoredStage) {
  if (dlqTriageSweepDeadLetter) {
    createDlqAlarms({
      label: 'dlq-triage-sweep',
      displayName: 'DLQ Triage Sweep',
      application: 'LiveOps',
      queue: dlqTriageSweepDeadLetter.queue,
    });
  }
  for (const dlq of ALARMED_DLQS) {
    createDlqAlarms(dlq);
  }

  if (youngAccountSpendAlertDeadLetter) {
    createDlqAlarms({
      label: 'young-account-spend-alert',
      displayName: 'Young Account Spend Alert',
      application: 'Signup',
      queue: youngAccountSpendAlertDeadLetter.queue,
    });
  }

  // Exists only on stages that send campaign mail (infra/sesFeedback.ts).
  if (sesFeedbackQueueDLQ) {
    createDlqAlarms({
      label: 'ses-feedback',
      displayName: 'SES Feedback',
      application: 'EmailMarketing',
      queue: sesFeedbackQueueDLQ,
    });
  }

  if (apiProbeDetectorDeadLetter) {
    createDlqAlarms({
      label: 'api-probe-detector',
      displayName: 'API Probe Detector',
      application: 'Security',
      queue: apiProbeDetectorDeadLetter.queue,
    });
  }

  if (detectionClearCaseDigestDeadLetter) {
    createDlqAlarms({
      label: 'detection-clear-case-digest',
      displayName: 'Detection Clear-Case Digest',
      application: 'Security',
      queue: detectionClearCaseDigestDeadLetter.queue,
    });
  }

  if (imageModerationReviewSweepDeadLetter) {
    createDlqAlarms({
      label: 'image-moderation-review-sweep',
      displayName: 'Image Moderation Review Sweep',
      application: 'Moderation',
      queue: imageModerationReviewSweepDeadLetter.queue,
    });
  }

  if (feedbackEscalationSweepDeadLetter) {
    createDlqAlarms({
      label: 'feedback-escalation-sweep',
      displayName: 'Feedback Escalation Sweep',
      application: 'Support',
      queue: feedbackEscalationSweepDeadLetter.queue,
    });
  }

  if (spendMonitorDeadLetter) {
    createDlqAlarms({
      label: 'spend-monitor',
      displayName: 'Spend Monitor',
      application: 'Billing',
      queue: spendMonitorDeadLetter.queue,
    });
  }

  if (signupGrantHeldReleaseDeadLetter) {
    createDlqAlarms({
      label: 'signup-grant-held-release',
      displayName: 'Signup Grant Held Release',
      application: 'Signup',
      queue: signupGrantHeldReleaseDeadLetter.queue,
    });
  }

  if (torExitRefreshDeadLetter) {
    createDlqAlarms({
      label: 'tor-exit-refresh',
      displayName: 'Tor Exit List Refresh',
      application: 'Signup',
      queue: torExitRefreshDeadLetter.queue,
    });
  }

  if (temporarySettingsSweepDeadLetter) {
    createDlqAlarms({
      label: 'temporary-settings-sweep',
      displayName: 'Temporary Settings Sweep',
      application: 'Admin',
      queue: temporarySettingsSweepDeadLetter.queue,
    });
  }

  if (revenueSnapshotDeadLetter) {
    createDlqAlarms({
      label: 'revenue-snapshot',
      displayName: 'Revenue Snapshot',
      application: 'Billing',
      queue: revenueSnapshotDeadLetter.queue,
    });
  }

  if (subscriptionReconciliationDeadLetter) {
    createDlqAlarms({
      label: 'subscription-reconciliation',
      displayName: 'Subscription Reconciliation',
      application: 'Billing',
      queue: subscriptionReconciliationDeadLetter.queue,
    });
  }

  if (paymentReviewSyncDeadLetter) {
    createDlqAlarms({
      label: 'payment-review-sync',
      displayName: 'Payment Review Sync',
      application: 'Billing',
      queue: paymentReviewSyncDeadLetter.queue,
    });
  }

  if (accountDeletionSweepDeadLetter) {
    createDlqAlarms({
      label: 'account-deletion-sweep',
      displayName: 'Account Deletion Sweep',
      application: 'Account',
      queue: accountDeletionSweepDeadLetter.queue,
    });
  }

  if (lakeDigestDeadLetter) {
    createDlqAlarms({
      label: 'lake-digest',
      displayName: 'Lake Digest',
      application: 'DataLakes',
      queue: lakeDigestDeadLetter.queue,
    });
  }

  if (organizationRetentionDeadLetter) {
    createDlqAlarms({
      label: 'organization-retention',
      displayName: 'Organization Retention',
      application: 'Organization',
      queue: organizationRetentionDeadLetter.queue,
    });
  }

  if (dataRetentionEnforcementDeadLetter) {
    createDlqAlarms({
      label: 'data-retention-enforcement',
      displayName: 'Data Retention Enforcement',
      application: 'Users',
      queue: dataRetentionEnforcementDeadLetter.queue,
    });
  }

  // S3 invokes the Lambda directly; the registry exposes this DLQ without a replay destination.
  createDlqAlarms({
    label: 'fab-file-moderation',
    displayName: 'FabFile Moderation',
    application: 'FabFileProcessing',
    queue: fabFileModerationDLQ,
  });

  // Event bus dead letters - alarm-only for the same reason: they back EventBridge rule
  // targets and their Lambdas' async-invoke failures, not a queue consumer, so there is no
  // source queue to replay into (see infra/eventBusDeadLetter.ts).
  createDlqAlarms({
    label: 'telemetry-alert-rule',
    displayName: 'Telemetry Alert Rule',
    application: 'TelemetryAlerts',
    queue: telemetryAlertDeadLetter.queue,
  });
  createDlqAlarms({
    label: 'moderation-alerts',
    displayName: 'Moderation Escalation Alerts',
    application: 'ModerationAlerts',
    queue: moderationAlertsDeadLetter.queue,
  });
  createDlqAlarms({
    label: 'session-enrichment',
    displayName: 'Session Enrichment',
    application: 'SessionEnrichment',
    queue: sessionEnrichmentDeadLetter.queue,
  });
  createDlqAlarms({
    label: 'billing-events',
    displayName: 'Billing Events',
    application: 'Billing',
    queue: billingEventsDeadLetter.queue,
  });
  createDlqAlarms({
    label: 'email-events',
    displayName: 'Email Events',
    application: 'Email',
    queue: emailEventsDeadLetter.queue,
  });
  createDlqAlarms({
    label: 'push-events',
    displayName: 'Push Events',
    application: 'Notifications',
    queue: pushEventsDeadLetter.queue,
  });
  createDlqAlarms({
    label: 'notebook-events',
    displayName: 'Notebook Events',
    application: 'NotebookCuration',
    queue: notebookEventsDeadLetter.queue,
  });
  createDlqAlarms({
    label: 'completion-events',
    displayName: 'Completion Events',
    application: 'Completions',
    queue: completionEventsDeadLetter.queue,
  });
}

if (businessMetricAlertsDLQ && dlqAlarmTopic) {
  createDlqAlarms({
    label: 'business-metric-alerts',
    displayName: 'Business Metric Alerts',
    application: 'Analytics',
    queue: businessMetricAlertsDLQ,
  });
}

if (sideAppHealthAlertsDLQ && dlqAlarmTopic) {
  createDlqAlarms({
    label: 'side-app-health-alerts',
    displayName: 'Side App Health Alerts',
    application: 'SideApps',
    queue: sideAppHealthAlertsDLQ,
  });
}

if (statusTickDLQ && dlqAlarmTopic) {
  createDlqAlarms({
    label: 'status-tick',
    displayName: 'Status Tick',
    application: 'StatusPage',
    queue: statusTickDLQ,
  });
}

if (integrationHealthCheckDeadLetter && dlqAlarmTopic) {
  createDlqAlarms({
    label: 'integration-health-check',
    displayName: 'Integration Health Check',
    application: 'Integrations',
    queue: integrationHealthCheckDeadLetter.queue,
  });
}

// --- Dashboard ---

export let dlqHealthDashboard: aws.cloudwatch.Dashboard | undefined;

if (isMonitoredStage) {
  const dlqNames = ALARMED_DLQS.map(d => d.queue.nodes.queue.name);

  const dashboardBody = $util
    .all([$util.all(dlqNames), aws.getRegionOutput().name, aws.getCallerIdentityOutput().accountId])
    .apply(([names, region, accountId]) => {
      const alarmArns = ALARMED_DLQS.flatMap(d => [
        `arn:aws:cloudwatch:${region}:${accountId}:alarm:${$app.name}-${$app.stage}-dlq-${d.label}-messages`,
        `arn:aws:cloudwatch:${region}:${accountId}:alarm:${$app.name}-${$app.stage}-dlq-${d.label}-age`,
      ]);
      // Include the OOB alarms for the alarm-pipeline DLQ itself so they appear in the
      // health overview widget alongside the rest of the fleet.
      alarmArns.push(
        `arn:aws:cloudwatch:${region}:${accountId}:alarm:${$app.name}-${$app.stage}-dlq-alarm-handler-dlq-messages`,
        `arn:aws:cloudwatch:${region}:${accountId}:alarm:${$app.name}-${$app.stage}-dlq-alarm-handler-dlq-age`
      );

      const widgets: Record<string, unknown>[] = [
        // Row 0: Alarm Status Overview
        {
          type: 'alarm',
          x: 0,
          y: 0,
          width: 24,
          height: 4,
          properties: {
            title: 'DLQ Health Overview - All Queues',
            alarms: alarmArns,
          },
        },
      ];

      // Per-DLQ metric widgets: 2 per row, message count + age on dual Y axes
      ALARMED_DLQS.forEach((dlq, idx) => {
        const queueName = names[idx];
        const row = Math.floor(idx / 2);
        const col = idx % 2;
        const y = 4 + row * 6;

        widgets.push({
          type: 'metric',
          x: col * 12,
          y,
          width: 12,
          height: 6,
          properties: {
            title: `${dlq.displayName} DLQ`,
            metrics: [
              [
                'AWS/SQS',
                'ApproximateNumberOfMessagesVisible',
                'QueueName',
                queueName,
                { stat: 'Maximum', label: 'Messages Visible', color: '#d62728' },
              ],
              [
                'AWS/SQS',
                'ApproximateAgeOfOldestMessage',
                'QueueName',
                queueName,
                { stat: 'Maximum', label: 'Oldest Message Age (s)', yAxis: 'right', color: '#ff7f0e' },
              ],
            ],
            view: 'timeSeries',
            stacked: false,
            region,
            period: 60,
            yAxis: {
              left: { min: 0, label: 'Message Count' },
              right: { min: 0, label: 'Age (seconds)' },
            },
            annotations: {
              horizontal: [{ value: 3600, label: '1 Hour Threshold', yAxis: 'right', fill: 'above' }],
            },
          },
        });
      });

      return JSON.stringify({ widgets });
    });

  dlqHealthDashboard = new aws.cloudwatch.Dashboard('DlqHealthDashboard', {
    dashboardName: `${$app.name}-${$app.stage}-dlq-health`,
    dashboardBody,
  });
}
