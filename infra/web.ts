import {
  appFilesBucket,
  fabFileBucket,
  generatedImagesBucket,
  publishedArtifactsBucket,
  qaArtifactsBucket,
  historyImportBucket,
  uploadCompleteFunction,
  notebookImportFunction,
} from './buckets';
import {
  DEFAULT_LAMBDA_ENVIRONMENT,
  isPreviewStage,
  PRODUCTION_STAGES,
  runsScheduledJobs,
  TEST_DECISION_PROVIDER_ENVIRONMENT,
  TEST_GENERATION_PROVIDER_ENVIRONMENT,
} from './constants';
import { attackSimulationFunction, modelDiscoveryFunction } from './cron';
// web -> agentExecutor -> websocket is acyclic: websocket.ts deliberately does
// not import agentExecutor (the agent_execute route is declared the other way
// round to break exactly that cycle).
import { agentExecutor, agentContinuationQueueSubscription } from './agentExecutor';
import {
  emailJobQueue,
  emailBatchQueue,
  emailBatchQueueDLQ,
  emailJobQueueDLQ,
  emailBatchQueueSubscription,
  emailJobQueueSubscription,
} from './emailMarketing';
import { sesFeedbackQueue, sesFeedbackQueueDLQ, sesFeedbackQueueSubscription } from './sesFeedback';
import {
  emailParserQueueSubscription,
  emailAnalyzerQueueSubscription,
  emailIngestionQueue,
  emailAnalysisQueue,
  emailIngestionQueueDLQ,
  emailAnalysisQueueDLQ,
} from './emailIngestion';
import {
  eventBus,
  telemetryAlertDeadLetter,
  moderationAlertsDeadLetter,
  sessionEnrichmentDeadLetter,
  billingEventsDeadLetter,
  emailEventsDeadLetter,
  emailSendSubscription,
  pushEventsDeadLetter,
  notebookEventsDeadLetter,
  completionEventsDeadLetter,
} from './eventBus';
import { youngAccountSpendAlertDeadLetter } from './youngAccountSpendAlertDeadLetter';
import { apiProbeDetectorDeadLetter } from './apiProbeDetectorDeadLetter';
import { detectionClearCaseDigestDeadLetter } from './detectionClearCaseDigestDeadLetter';
import { imageModerationReviewSweepDeadLetter } from './imageModerationReviewSweepDeadLetter';
import { feedbackEscalationSweepDeadLetter } from './feedbackEscalationSweepDeadLetter';
import { spendMonitorDeadLetter } from './spendMonitorDeadLetter';
import { signupGrantHeldReleaseDeadLetter } from './signupGrantHeldReleaseDeadLetter';
import { torExitRefreshDeadLetter } from './torExitRefreshDeadLetter';
import { temporarySettingsSweepDeadLetter } from './temporarySettingsSweepDeadLetter';
import { revenueSnapshotDeadLetter } from './revenueSnapshotDeadLetter';
import { paymentReviewSyncDeadLetter } from './paymentReviewSyncDeadLetter';
import { subscriptionReconciliationDeadLetter } from './subscriptionReconciliationDeadLetter';
import { accountDeletionSweepDeadLetter } from './accountDeletionSweepDeadLetter';
import { lakeDigestDeadLetter } from './lakeDigestDeadLetter';
import { dlqTriageSweepDeadLetter } from './dlqTriageSweepDeadLetter';
import { organizationRetentionDeadLetter } from './organizationRetention';
import { dataRetentionEnforcementDeadLetter } from './dataRetentionEnforcement';
import { businessMetricAlertsDLQ } from './businessMetricAlerts';
import { sideAppHealthAlertsDLQ } from './sideAppHealthAlerts';
import { statusTickDLQ } from './statusPage';
import { statusSiteWebEnvironment } from './statusSnapshotAccess';
import { integrationHealthCheckDeadLetter } from './integrationHealthCheckDeadLetter';
import { dlqAlarmHandlerDlq } from './dlqAlarmHandlerDeadLetter';
import { mcpHandler } from './mcp';
import { remoteMcpHandler } from './remoteMcp';
import { reactArtifactTranspiler } from './reactArtifactTranspiler';
import { providerFederation } from './providerFederation';
import { mailStatusEnvironment } from './mailTransport';
import { statusProbeAccess } from './statusProbeAccess';
import {
  fabFileChunkQueue,
  fabFileVectorizeQueue,
  generationCallbackQueue,
  imageEditQueue,
  imageGenerationQueue,
  generationJobQueue,
  renderJobQueue,
  researchEngineQueue,
  agentProactiveMessageQueue,
  slackExportQueue,
  githubWebhookQueue,
  callableFunctionCallQueue,
  questExportQueue,
  accountDataExportQueue,
  accountErasureQueue,
  publishThumbnailQueue,
  publishThumbnailQueueDLQ,
  generatedMediaPurgeQueue,
  generatedMediaPurgeQueueDLQ,
  dataLakeCleanupQueue,
  dataLakeCleanupQueueDLQ,
  dataLakeTaxonomyQueue,
  dataLakeTaxonomyQueueDLQ,
  dataLakeResearchQueue,
  dataLakeResearchQueueDLQ,
  lakeMemoryQueue,
  lakeMemoryQueueDLQ,
  riskEvidenceQueue,
  riskEvidenceQueueDLQ,
  lakeInconsistencyModelQueue,
  lakeInconsistencyModelQueueDLQ,
  driveLakeIngestQueue,
  driveLakeIngestQueueDLQ,
  driveDisconnectPurgeQueue,
  driveDisconnectPurgeQueueDLQ,
  githubLakeIngestQueue,
  githubLakeIngestQueueDLQ,
  githubLakeRevokeQueue,
  githubLakeRevokeQueueDLQ,
  whatsNewGenerationQueue,
  notebookCurationQueue,
  webhookDeliveryQueue,
  // DLQ exports used by the dlqUrls Linkable (not directly linked to avoid IAM bloat).
  fabFileChunkQueueDLQ,
  fabFileModerationDLQ,
  fabFileVectorizeQueueDLQ,
  generationCallbackQueueDLQ,
  imageGenerationDLQ,
  imageEditDLQ,
  generationJobDLQ,
  renderJobDLQ,
  researchEngineQueueDLQ,
  whatsNewGenerationQueueDLQ,
  notebookCurationQueueDLQ,
  agentProactiveMessageQueueDLQ,
  slackExportQueueDLQ,
  githubWebhookQueueDLQ,
  webhookDeliveryQueueDLQ,
  callableFunctionCallQueueDLQ,
  questExportQueueDLQ,
  accountDataExportQueueDLQ,
  accountErasureQueueDLQ,
  tavernHeartbeatQueue,
  tavernHeartbeatQueueDLQ,
  deepAgentWakeQueue,
  deepAgentWakeQueueDLQ,
  sreFixQueue,
  sreJobQueue,
  sreFixQueueDLQ,
  sreJobQueueDLQ,
  overwatchAnalyticsQueue,
  overwatchAnalyticsQueueDLQ,
  overwatchAnalyticsEmitDLQ,
  agentContinuationQueue,
  agentContinuationQueueDLQ,
  bobRunQueue,
  bobRunQueueDLQ,
  libreoncologyAudioRenderQueue,
  libreoncologyAudioRenderQueueDLQ,
  contributedQueues,
  fabFileChunkQueueSubscription,
  fabFileVectorizeQueueSubscription,
  generationCallbackQueueSubscription,
  imageGenerationQueueSubscription,
  imageEditQueueSubscription,
  generationJobQueueSubscription,
  researchEngineQueueSubscription,
  whatsNewGenerationQueueSubscription,
  notebookCurationQueueSubscription,
  agentProactiveMessageQueueSubscription,
  slackExportQueueSubscription,
  githubWebhookQueueSubscription,
  webhookDeliveryQueueSubscription,
  callableFunctionCallQueueSubscription,
  questExportQueueSubscription,
  accountDataExportQueueSubscription,
  accountErasureQueueSubscription,
  publishThumbnailQueueSubscription,
  dataLakeCleanupQueueSubscription,
  dataLakeTaxonomyQueueSubscription,
  dataLakeResearchQueueSubscription,
  lakeMemoryQueueSubscription,
  riskEvidenceQueueSubscription,
  lakeInconsistencyModelQueueSubscription,
  driveLakeIngestQueueSubscription,
  driveDisconnectPurgeQueueSubscription,
  githubLakeIngestQueueSubscription,
  githubLakeRevokeQueueSubscription,
  deepAgentWakeQueueSubscription,
  sreFixQueueSubscription,
  sreJobQueueSubscription,
  overwatchAnalyticsQueueSubscription,
  bobRunQueueSubscription,
  libreoncologyAudioRenderQueueSubscription,
  generatedMediaPurgeQueueSubscription,
} from './queues';
import { imageProcessor } from './functions';
import { chatCompletion, chatCompletionSharedOriginUrl } from './chatCompletion';
import { searxngUrl } from './searxng';
import { router, routerDistributionId, cdnUrlForLambdaEnv, appUrlForLambdaEnv, originVerifySecret } from './router';
import { allSecrets } from './secrets';
import { migratorInvocation } from './database';
import { websocketApi } from './websocket';
import { lambdaVpc } from './vpc';
import { wafLabelForwarding, wafQueryWebAclArn, wafReadPermissions, wafWebAclArn } from './waf';
import { mailBodyEnvironment, mailBodyPutPermission } from './mailBodyOffload';
import { callableFunctionDataForWeb } from './callableFunctionData';
import { previewSleepForWeb, previewSleepTargetsLink } from './previewSleep';
import { statusEcsServicesLink, statusOpsSignalsForWeb } from './statusOpsSignals';
import { checkLambdaEnvironmentSize, withoutEmptyValues } from './lambdaEnvironmentSize';
import { callableFunctionSourceFetchForWeb } from './callableFunctionSourceFetch';
import { callableFunctionRuntimeForCallers } from './callableFunctionRuntime';
import { openNextBuildCommand } from '../scripts/opennext-build-command.mjs';
import { LOAD_SERVER_BUNDLE_IN_INIT } from './nextServerInit';
import { packageServerAsImage, WEB_SERVER_IMAGE } from './nextServerImage';

// Every queue this stage creates, by SST's physical-name prefix. SST keeps `${app}-${stage}-`
// in front of a queue name only while app + stage + logical name + 2 fit in 71 characters (SQS's
// 80 minus its 9-character random suffix); past that it truncates the app name or drops it, and
// the queue would fall outside the grant below. stageScopedQueueUrls fails the deploy in that case
// instead of letting the longest-named queues lose access while the rest keep working.
const stageQueuePrefix = `${$app.name}-${$app.stage}-`;
const stageQueueArns = $interpolate`arn:${aws.getPartitionOutput().partition}:sqs:${aws.getRegionOutput().name}:${aws.getCallerIdentityOutput().accountId}:${stageQueuePrefix}*`;
const stageScopedQueueUrls = (urls: Record<string, $util.Output<string>>): Record<string, $util.Output<string>> =>
  Object.fromEntries(
    Object.entries(urls).map(([key, url]) => [
      key,
      url.apply(value => {
        const name = value.slice(value.lastIndexOf('/') + 1);
        if (!name.startsWith(stageQueuePrefix)) {
          throw new Error(
            `Queue ${name} (${key}) does not start with ${stageQueuePrefix}, so the web function's SQS grant ` +
              'would not cover it. Shorten the app name or stage name so app + stage + queue name fit in 71 characters.'
          );
        }
        return value;
      }),
    ])
  );

// SQS queue URLs bundled as Linkable resources. Stored in resource.enc at deploy
// time: no IAM statements generated, no env var size concerns. The stage-scoped SQS
// statement on the server function (stageQueueArns above) grants runtime access.
const dlqUrls = new sst.Linkable('dlqUrls', {
  properties: {
    ...stageScopedQueueUrls({
      // Contributed entries go first so a core key always wins.
      ...Object.fromEntries(Object.values(contributedQueues).map(({ spec, dlq }) => [spec.label, dlq.url])),
      'fab-file-vectorize': fabFileVectorizeQueueDLQ.url,
      'fab-file-chunk': fabFileChunkQueueDLQ.url,
      'generation-callback': generationCallbackQueueDLQ.url,
      'image-generation': imageGenerationDLQ.url,
      'image-edit': imageEditDLQ.url,
      'generation-job': generationJobDLQ.url,
      'render-job': renderJobDLQ.url,
      'research-engine': researchEngineQueueDLQ.url,
      'release-notes': whatsNewGenerationQueueDLQ.url,
      'notebook-curation': notebookCurationQueueDLQ.url,
      'agent-proactive-message': agentProactiveMessageQueueDLQ.url,
      'slack-export': slackExportQueueDLQ.url,
      'github-webhook': githubWebhookQueueDLQ.url,
      'webhook-delivery': webhookDeliveryQueueDLQ.url,
      'callable-function-call': callableFunctionCallQueueDLQ.url,
      'quest-export': questExportQueueDLQ.url,
      'account-data-export': accountDataExportQueueDLQ.url,
      'account-erasure': accountErasureQueueDLQ.url,
      'email-ingestion': emailIngestionQueueDLQ.url,
      'email-analysis': emailAnalysisQueueDLQ.url,
      'email-batch': emailBatchQueueDLQ.url,
      'email-job': emailJobQueueDLQ.url,
      ...(sesFeedbackQueueDLQ && { 'ses-feedback': sesFeedbackQueueDLQ.url }),
      'tavern-heartbeat': tavernHeartbeatQueueDLQ.url,
      'deep-agent-wake': deepAgentWakeQueueDLQ.url,
      'sre-fix': sreFixQueueDLQ.url,
      'sre-job': sreJobQueueDLQ.url,
      'overwatch-analytics': overwatchAnalyticsQueueDLQ.url,
      'overwatch-analytics-emit': overwatchAnalyticsEmitDLQ.url,
      'agent-continuation': agentContinuationQueueDLQ.url,
      'bob-run': bobRunQueueDLQ.url,
      'libreoncology-audio-render': libreoncologyAudioRenderQueueDLQ.url,
      'data-lake-cleanup': dataLakeCleanupQueueDLQ.url,
      'data-lake-taxonomy': dataLakeTaxonomyQueueDLQ.url,
      'data-lake-research': dataLakeResearchQueueDLQ.url,
      'lake-memory': lakeMemoryQueueDLQ.url,
      'risk-evidence': riskEvidenceQueueDLQ.url,
      'lake-inconsistency-model': lakeInconsistencyModelQueueDLQ.url,
      'drive-lake-ingest': driveLakeIngestQueueDLQ.url,
      'drive-disconnect-purge': driveDisconnectPurgeQueueDLQ.url,
      'github-lake-ingest': githubLakeIngestQueueDLQ.url,
      'github-lake-revoke': githubLakeRevokeQueueDLQ.url,
      'publish-thumbnail': publishThumbnailQueueDLQ.url,
      'generated-media-purge': generatedMediaPurgeQueueDLQ.url,
      'fab-file-moderation': fabFileModerationDLQ.url,
      'telemetry-alert-rule': telemetryAlertDeadLetter.queue.url,
      'moderation-alerts': moderationAlertsDeadLetter.queue.url,
      'session-enrichment': sessionEnrichmentDeadLetter.queue.url,
      'billing-events': billingEventsDeadLetter.queue.url,
      'email-events': emailEventsDeadLetter.queue.url,
      'push-events': pushEventsDeadLetter.queue.url,
      'notebook-events': notebookEventsDeadLetter.queue.url,
      'completion-events': completionEventsDeadLetter.queue.url,
      ...(youngAccountSpendAlertDeadLetter && {
        'young-account-spend-alert': youngAccountSpendAlertDeadLetter.queue.url,
      }),
      ...(apiProbeDetectorDeadLetter && { 'api-probe-detector': apiProbeDetectorDeadLetter.queue.url }),
      ...(detectionClearCaseDigestDeadLetter && {
        'detection-clear-case-digest': detectionClearCaseDigestDeadLetter.queue.url,
      }),
      ...(imageModerationReviewSweepDeadLetter && {
        'image-moderation-review-sweep': imageModerationReviewSweepDeadLetter.queue.url,
      }),
      ...(feedbackEscalationSweepDeadLetter && {
        'feedback-escalation-sweep': feedbackEscalationSweepDeadLetter.queue.url,
      }),
      ...(spendMonitorDeadLetter && { 'spend-monitor': spendMonitorDeadLetter.queue.url }),
      ...(signupGrantHeldReleaseDeadLetter && {
        'signup-grant-held-release': signupGrantHeldReleaseDeadLetter.queue.url,
      }),
      ...(torExitRefreshDeadLetter && { 'tor-exit-refresh': torExitRefreshDeadLetter.queue.url }),
      ...(temporarySettingsSweepDeadLetter && {
        'temporary-settings-sweep': temporarySettingsSweepDeadLetter.queue.url,
      }),
      ...(revenueSnapshotDeadLetter && { 'revenue-snapshot': revenueSnapshotDeadLetter.queue.url }),
      ...(paymentReviewSyncDeadLetter && {
        'payment-review-sync': paymentReviewSyncDeadLetter.queue.url,
      }),
      ...(subscriptionReconciliationDeadLetter && {
        'subscription-reconciliation': subscriptionReconciliationDeadLetter.queue.url,
      }),
      ...(accountDeletionSweepDeadLetter && { 'account-deletion-sweep': accountDeletionSweepDeadLetter.queue.url }),
      ...(lakeDigestDeadLetter && { 'lake-digest': lakeDigestDeadLetter.queue.url }),
      ...(dlqTriageSweepDeadLetter && { 'dlq-triage-sweep': dlqTriageSweepDeadLetter.queue.url }),
      ...(organizationRetentionDeadLetter && { 'organization-retention': organizationRetentionDeadLetter.queue.url }),
      ...(dataRetentionEnforcementDeadLetter && {
        'data-retention-enforcement': dataRetentionEnforcementDeadLetter.queue.url,
      }),
      ...(businessMetricAlertsDLQ && { 'business-metric-alerts': businessMetricAlertsDLQ.url }),
      ...(sideAppHealthAlertsDLQ && { 'side-app-health-alerts': sideAppHealthAlertsDLQ.url }),
      ...(statusTickDLQ && { 'status-tick': statusTickDLQ.url }),
      ...(integrationHealthCheckDeadLetter && {
        'integration-health-check': integrationHealthCheckDeadLetter.queue.url,
      }),
    }),
    // This raw AWS queue retains its existing provider-assigned physical name.
    ...(dlqAlarmHandlerDlq && { 'alarm-handler': dlqAlarmHandlerDlq.url }),
  },
});

// Lambda function names exposed via sst.Linkable to avoid generating per-resource IAM
// statements when the frontend only needs the function *name* for invocation. The
// `lambda:InvokeFunction` statement in webRuntimePermissions names exactly these functions; add a
// target here and there together.
const lambdaFunctionNames = new sst.Linkable('lambdaFunctionNames', {
  properties: {
    attackSimulation: attackSimulationFunction.name,
    // Admin "Run now" (pages/api/admin/model-discovery) invokes the same
    // function the discovery cron targets, with { trigger: 'manual' }.
    modelDiscovery: modelDiscoveryFunction.name,
    // The WebSocket `agent_execute` handler reaches the agent executor function
    // through its own link; the name is surfaced here for the frontend.
    agentExecutor: agentExecutor.name,
    // Admin "Send test email" asks the worker that delivers mail to run the test
    // (packages/server-utils/src/utils/mailer/testEmail.ts).
    emailSend: emailSendSubscription.nodes.function.apply(fn => fn.name),
    // Publish-time React transpilation (server-utils services/publish/reactBundleRunner.ts).
    reactArtifactTranspiler: reactArtifactTranspiler.name,
  },
});

const sourceQueueUrls = new sst.Linkable('sourceQueueUrls', {
  properties: stageScopedQueueUrls({
    ...Object.fromEntries(Object.values(contributedQueues).map(({ spec, queue }) => [spec.name, queue.url])),
    emailJobQueue: emailJobQueue.url,
    // DLQ replay of ses-feedback resolves its source queue here (dlqRegistry.ts).
    ...(sesFeedbackQueue && { sesFeedbackQueue: sesFeedbackQueue.url }),
    fabFileChunkQueue: fabFileChunkQueue.url,
    fabFileVectorizeQueue: fabFileVectorizeQueue.url,
    generationCallbackQueue: generationCallbackQueue.url,
    imageGenerationQueue: imageGenerationQueue.url,
    imageEditQueue: imageEditQueue.url,
    generationJobQueue: generationJobQueue.url,
    renderJobQueue: renderJobQueue.url,
    researchEngineQueue: researchEngineQueue.url,
    agentProactiveMessageQueue: agentProactiveMessageQueue.url,
    slackExportQueue: slackExportQueue.url,
    githubWebhookQueue: githubWebhookQueue.url,
    callableFunctionCallQueue: callableFunctionCallQueue.url,
    questExportQueue: questExportQueue.url,
    accountDataExportQueue: accountDataExportQueue.url,
    accountErasureQueue: accountErasureQueue.url,
    whatsNewGenerationQueue: whatsNewGenerationQueue.url,
    notebookCurationQueue: notebookCurationQueue.url,
    webhookDeliveryQueue: webhookDeliveryQueue.url,
    emailBatchQueue: emailBatchQueue.url,
    emailIngestionQueue: emailIngestionQueue.url,
    emailAnalysisQueue: emailAnalysisQueue.url,
    tavernHeartbeatQueue: tavernHeartbeatQueue.url,
    deepAgentWakeQueue: deepAgentWakeQueue.url,
    sreFixQueue: sreFixQueue.url,
    sreJobQueue: sreJobQueue.url,
    overwatchAnalyticsQueue: overwatchAnalyticsQueue.url,
    agentContinuationQueue: agentContinuationQueue.url,
    bobRunQueue: bobRunQueue.url,
    libreoncologyAudioRenderQueue: libreoncologyAudioRenderQueue.url,
    dataLakeCleanupQueue: dataLakeCleanupQueue.url,
    dataLakeTaxonomyQueue: dataLakeTaxonomyQueue.url,
    dataLakeResearchQueue: dataLakeResearchQueue.url,
    lakeMemoryQueue: lakeMemoryQueue.url,
    riskEvidenceQueue: riskEvidenceQueue.url,
    lakeInconsistencyModelQueue: lakeInconsistencyModelQueue.url,
    driveLakeIngestQueue: driveLakeIngestQueue.url,
    driveDisconnectPurgeQueue: driveDisconnectPurgeQueue.url,
    githubLakeIngestQueue: githubLakeIngestQueue.url,
    githubLakeRevokeQueue: githubLakeRevokeQueue.url,
    publishThumbnailQueue: publishThumbnailQueue.url,
    generatedMediaPurgeQueue: generatedMediaPurgeQueue.url,
  }),
});

// Coupled to the `next` version in apps/client/package.json. next >=16.3.8 keys the response
// cache by a scoped route-cache key; OpenNext <4.1.7 seeds and looks up the bare pathname, so
// every prerendered route misses and runs its handler in the Lambda (e.g. /serwist/sw.js 500s).
// next >=16.5 needs OpenNext >=4.2.2: older builds cannot bundle @next/safe-image-optimization
// and call the pre-16.5 image optimizer signatures.
// Keep this a string literal: scripts/check-opennext-build.mjs reads it out of this file.
const openNextVersion = '4.2.2';

// The server role's static grants live in two managed policies (attached after `web` below), not in
// `permissions:`. SST builds one inline policy per role from `link:` plus `permissions:` and AWS caps a
// role's inline policies at 10,240 bytes, which a long preview stage name overflows: every ARN repeats
// the stage. Each managed policy has its own 6,144 byte budget, split by theme to stay clear of it.

// Runtime grants: AI services, mail, queues, cross-function invokes and the callable-function paths.
const webRuntimePermissions = [
  mailBodyPutPermission(appFilesBucket),
  {
    actions: ['bedrock:*'],
    resources: ['*'],
  },
  {
    // Image content moderation: /api/chat?wait=true and /api/opti run the tool loop
    // inline in this Lambda, so the image_generation/edit_image tools' moderation gate calls
    // DetectModerationLabels here. Without this the gate fails closed and breaks image gen.
    actions: ['rekognition:DetectModerationLabels'],
    resources: ['*'],
  },
  {
    actions: [
      'transcribe:StartTranscriptionJob',
      'transcribe:GetTranscriptionJob',
      'transcribe:ListTranscriptionJobs',
      'transcribe:DeleteTranscriptionJob',
    ],
    resources: ['*'],
  },
  {
    // Invoked by name through the lambdaFunctionNames Linkable: admin "Run now" for the attack
    // simulation and model discovery, QuestMaster node dispatch, the admin test email, and
    // React artifact transpilation. The other functions this Lambda invokes (mcpHandler,
    // remoteMcpHandler, the two import-complete functions) are linked above and carry their
    // own invoke grant.
    actions: ['lambda:InvokeFunction'],
    resources: [
      attackSimulationFunction.arn,
      modelDiscoveryFunction.arn,
      agentExecutor.arn,
      emailSendSubscription.nodes.function.apply(fn => fn.arn),
      reactArtifactTranspiler.arn,
    ],
  },
  {
    actions: ['events:PutEvents'],
    resources: ['*'],
  },
  {
    // CloudWatch metrics for What's New modal sync and generation
    actions: ['cloudwatch:PutMetricData'],
    resources: ['*'],
  },
  {
    // Admin DLQ replay (receive and delete from DLQs, hand back the messages a replay-by-ID
    // search received but was not asked for, send to source queues, read depth) and the
    // API routes that enqueue work through sourceQueueUrls, limited to this stage's queues. One
    // prefix pattern instead of one ARN per queue keeps the inline policy well under Lambda's
    // size cap, which is why the queue URLs travel as Linkables in the first place.
    // Pinned in infra/__tests__/webDlqReplayPermissions.test.ts.
    actions: [
      'sqs:ReceiveMessage',
      'sqs:DeleteMessage',
      'sqs:ChangeMessageVisibility',
      'sqs:GetQueueAttributes',
      'sqs:SendMessage',
    ],
    resources: [stageQueueArns, ...(dlqAlarmHandlerDlq ? [dlqAlarmHandlerDlq.arn] : [])],
  },
  {
    // Admin DLQ "View logs": finds the Lambda consumers of a source queue. ListEventSourceMappings
    // has no resource-level permissions, so it cannot be scoped. GetFunctionConfiguration is
    // granted per consumer by dlqConsumerLogsPolicy below and per dead-letter rule target in
    // infra/webDlqFunctionLogs.ts.
    actions: ['lambda:ListEventSourceMappings'],
    resources: ['*'],
  },
  {
    // CloudFront cache invalidation for What's New modal edit/delete
    actions: ['cloudfront:CreateInvalidation'],
    resources: [
      $interpolate`arn:${aws.getPartitionOutput().partition}:cloudfront::${aws.getCallerIdentityOutput().accountId}:distribution/${router.distributionID}`,
    ],
  },
  ...providerFederation.permissions,
  // The dispatcher for callable functions: it stores data files and signs the runtime's read links. The bucket
  // policy refuses these to every other principal (infra/callableFunctionDataPolicy.ts), so the async call consumer
  // (callableFunctionCallQueue in infra/queues.ts), which runs the same dispatcher, cannot read them.
  ...callableFunctionDataForWeb.permissions,
  ...previewSleepForWeb.permissions,
  ...callableFunctionSourceFetchForWeb.permissions,
  ...callableFunctionRuntimeForCallers.permissions,
];

// Admin and monitoring grants: the WAF and CloudWatch views, the incident view and the status page
// signals.
const webAdminInsightPermissions = [
  {
    // Read-only CloudFront GetDistribution access used by WAF Traffic/Logs Insights
    // to retrieve the WebACL ARN attached to the Router distribution.
    // Scoped to the Router distribution specifically - the only distribution queried for WebACL ARN discovery.
    actions: ['cloudfront:GetDistribution'],
    resources: [
      $interpolate`arn:${aws.getPartitionOutput().partition}:cloudfront::${aws.getCallerIdentityOutput().accountId}:distribution/${router.distributionID}`,
    ],
  },
  {
    // Read-only CloudWatch metrics for the WAF Traffic panel and the incident view; neither action is resource-scopable.
    actions: ['cloudwatch:GetMetricData', 'cloudwatch:ListMetrics'],
    resources: ['*'],
  },
  ...wafReadPermissions,
  // Incident view: lists this stage's alarms by name prefix.
  { actions: ['cloudwatch:DescribeAlarms'], resources: ['*'] },
  // Incident view: reads the router WebACL's rules and the size of each IP set they reference.
  { actions: ['wafv2:GetWebACL'], resources: [wafQueryWebAclArn] },
  {
    actions: ['wafv2:GetIPSet'],
    resources: [
      $interpolate`arn:${aws.getPartitionOutput().partition}:wafv2:us-east-1:${aws.getCallerIdentityOutput().accountId}:global/ipset/*/*`,
    ],
  },
  // Status page ops signals view: reads this stage's ECS service task counts.
  ...statusOpsSignalsForWeb.permissions,
  // Manual-tick stages run the status probes in this Lambda (admin run-checks), so they need the cron's reads.
  // The product token reads are attached as a managed policy below.
  ...(runsScheduledJobs ? [] : statusProbeAccess.probeReads),
];

export const web = new sst.aws.Nextjs(
  'frontend',
  {
    path: 'apps/client',
    openNextVersion,
    // With this set sst no longer builds the command from openNextVersion itself.
    buildCommand: openNextBuildCommand(openNextVersion),

    vpc: lambdaVpc,
    router: router ? { instance: router } : undefined,
    // The function URL keeps SST's default CORS, so it adds `Access-Control-Allow-Origin: *` to any
    // request with an Origin; handlers must not add a second (apps/client/server/utils/allowOrigin.ts).
    server: {
      timeout: '60 seconds',
      runtime: 'nodejs24.x',
      // Lambda CPU scales linearly with memory (1769 MB = 1 full vCPU). The default
      // 1024 MB (~0.58 vCPU) makes the cold start parse-bound: booting Next + parsing
      // the ~5-6 MB server bundle dominates INIT. Bumping to 2048 MB (~1.16 vCPU) ~2x
      // CPU to cut cold-start latency. Applied to all stages so staging is a faithful
      // cold-start proxy for prod. See docs/perf/mobile-startup-latency.md (M1.1).
      memory: '2048 MB',
    },
    link: [
      ...allSecrets,
      websocketApi,
      historyImportBucket,
      // JSON lists kept out of the 4 KB-capped environment (infra/lambdaEnvironmentSize.ts).
      previewSleepTargetsLink,
      statusEcsServicesLink,
      // Linked so the frontend can resolve Resource.ChatCompletion.url to POST quests.
      chatCompletion,
      imageProcessor,
      mcpHandler,
      remoteMcpHandler,
      fabFileBucket,
      generatedImagesBucket,
      appFilesBucket,
      publishedArtifactsBucket,
      qaArtifactsBucket,
      eventBus,
      uploadCompleteFunction,
      notebookImportFunction,
      lambdaFunctionNames,
      routerDistributionId,
      // WafWebAclArn is a Linkable (not a direct SST resource link) to avoid generating
      // per-resource IAM statements that could push the frontend Lambda over the 10KB limit.
      ...(wafWebAclArn ? [wafWebAclArn] : []),
      // SQS queue URLs passed via sst.Linkable to avoid IAM inline policy bloat.
      // Linkable stores properties in resource.enc without generating IAM statements.
      // The stage-scoped SQS statement (below) grants access to all of them.
      dlqUrls,
      sourceQueueUrls,
      // Directly linked (not folded into sourceQueueUrls) so the cron reconciler's
      // stuck-batch backstop can link the same queue via a plain import from './queues'
      // without a web.ts <-> cron.ts circular import (web.ts already imports cron.ts
      // exports). Resource.dataLakeTaxonomyQueue.url resolves in both Lambdas this way.
      dataLakeTaxonomyQueue,
      driveLakeIngestQueue,
      githubLakeIngestQueue,
      // The App's webhook (pages/api/webhooks/github/lake.ts) reads Resource.githubLakeRevokeQueue.url directly
      // to enqueue one purge message per affected connection, and the GitHub DELETE route queues its
      // disconnect purge on it (githubLakeConnection.ts) - the same reason
      // githubLakeIngestQueue above is linked directly rather than only through sourceQueueUrls.
      githubLakeRevokeQueue,
      // Directly linked for the plainer reason: `POST /api/data-lakes/:id/research/runs` reads
      // Resource.dataLakeResearchQueue.url to enqueue the run. Via sourceQueueUrls alone the key is
      // only reachable as Resource.sourceQueueUrls.dataLakeResearchQueue, and sst's Resource proxy
      // THROWS on an unlinked key rather than returning undefined - so the route's optional-chained
      // guard would never run and every start would 500.
      dataLakeResearchQueue,
      // Directly linked like dataLakeTaxonomyQueue: dispatchQuestCallback reads
      // Resource.generationCallbackQueue.url, which also has to resolve in the generation queue
      // Lambdas and the timeout sweep, where only direct links exist.
      generationCallbackQueue,
      // apps/client/server/auth/riskEvidence.ts reads Resource.riskEvidenceQueue.url directly to enqueue
      // refreshes; via sourceQueueUrls alone the key would not resolve on the Resource proxy.
      riskEvidenceQueue,
      // researchTaskJobs reads Resource.researchEngineQueue.url directly, the same lookup the research worker
      // uses; sourceQueueUrls is not linked there.
      researchEngineQueue,
    ],
    environment: {
      ...mailBodyEnvironment(appFilesBucket),
      ...callableFunctionDataForWeb.environment,
      ...previewSleepForWeb.environment,
      ...callableFunctionSourceFetchForWeb.environment,
      ...callableFunctionRuntimeForCallers.environment,
      ...DEFAULT_LAMBDA_ENVIRONMENT,
      B4M_DEPLOYED_REVISION: process.env.B4M_DEPLOYED_REVISION || '',
      B4M_BUILD_FINGERPRINT: process.env.B4M_BUILD_FINGERPRINT || '',
      IMPERSONATION_TTL_MINUTES: process.env.IMPERSONATION_TTL_MINUTES || '60',
      ...mailStatusEnvironment,
      // Admin preview and publish derive the same probed rows as the status tick; the read grant is
      // added only where the tick is manual (see permissions).
      ...statusProbeAccess.environment,
      ...TEST_GENERATION_PROVIDER_ENVIRONMENT,
      ...TEST_DECISION_PROVIDER_ENVIRONMENT,
      BEDROCK_COHERE_EMBED_MODEL_ID: process.env.BEDROCK_COHERE_EMBED_MODEL_ID?.trim() || '',
      NEXT_PUBLIC_SERVER_DOMAIN: process.env.SERVER_DOMAIN || '',
      // Optional https URL of another deployment's GET /api/v1/whats-new, served ahead of local notes.
      WHATS_NEW_FEED_URL: process.env.WHATS_NEW_FEED_URL || '',
      // Internal SearXNG (infra/searxng.ts), only where deployed. Inline web_search in this function
      // needs it as the backup to SerpAPI, same as chatCompletion/agentExecutor/queues.
      ...(searxngUrl ? { SEARXNG_BASE_URL: searxngUrl } : {}),
      // Locks the server function URL to the router (apps/client/proxy.ts 403s requests without the
      // matching header). Not under `sst dev`: Next runs locally there and nothing comes via CloudFront.
      // DISABLE_ORIGIN_VERIFY='true' ships the router stamp without the gate: use it on a stage's first
      // deploy (the Lambda env can update before the CloudFront Function reaches the edges, 403ing
      // everything meanwhile), then redeploy without it. Also the kill switch if the gate misfires.
      ...(!$dev && process.env.DISABLE_ORIGIN_VERIFY !== 'true'
        ? { ORIGIN_VERIFY_SECRET: originVerifySecret.result }
        : {}),
      // Set only when the attached ACL inserts the label headers (see resolveWafLabelForwarding).
      ...(wafLabelForwarding ? { WAF_LABEL_FORWARDING: 'true' } : {}),
      // Kill-switch for in-handler response gzip (apps/client/server/utils/sendMaybeGzip.ts).
      // Declared here so the lever is greppable from infra and survives a redeploy; set to
      // 'true' to fall back to plain res.json on every route using the helper.
      DISABLE_RESPONSE_GZIP: process.env.DISABLE_RESPONSE_GZIP || '',
      // Comma-separated API-key scopes whose route gates are still rolling out
      // (apps/client/server/middlewares/apiKeyScopeGate.ts). While a scope is listed,
      // a route requiring it logs a missing-scope key instead of 403ing it, so
      // production keys can be re-minted before enforcement starts. Empty (the
      // default) enforces every declared gate. Declared here so the lever is
      // greppable from infra; see docs/architecture/api-key-scope-rollout.md.
      API_KEY_SCOPE_STAGING: process.env.API_KEY_SCOPE_STAGING || '',
      // Grant-enforcement lever for the federated AI-token exchange (apps/client/pages/api/oauth/
      // ai-token.ts). Defaults to 'true' on production, dev and preview stages; empty (grace mode)
      // elsewhere. The env var is checked first so an explicit value (e.g. 'false') acts as a kill
      // switch even on production -- the handler enforces only on the exact string 'true'. Mirroring
      // API_KEY_SCOPE_STAGING: greppable from infra and flippable per stage without a code change.
      OAUTH_AI_TOKEN_ENFORCE_GRANT:
        process.env.OAUTH_AI_TOKEN_ENFORCE_GRANT ||
        (PRODUCTION_STAGES.includes($app.stage) || isPreviewStage ? 'true' : ''),
      // 'true' refuses the self-asserted 'identities' subject path (apps/client/server/auth/
      // verifyFederatedIdToken.ts). Off on every stage, production included: set it per stage only
      // once every live federated client uses subjectSource='sub'.
      OAUTH_AI_TOKEN_REQUIRE_SUB: process.env.OAUTH_AI_TOKEN_REQUIRE_SUB || '',
      APP_URL: $dev ? 'http://localhost:3000' : appUrlForLambdaEnv(),
      // Direct SSE completions endpoint advertised to the CLI via /api/settings/serverConfig.
      // Local `sst dev` has no CloudFront router mapping /api/ai/v1/completions to the
      // ChatCompletion service, so point at its local port (see infra/chatCompletion.ts dev
      // block). Hosted deploys leave it empty (CloudFront routes the same-origin path);
      // self-host operators set CHAT_COMPLETION_PUBLIC_URL to the service's published origin.
      CHAT_COMPLETION_PUBLIC_URL: $dev ? 'http://localhost:8788' : process.env.CHAT_COMPLETION_PUBLIC_URL || '',
      // Previews on the shared load balancer: the linked Resource.ChatCompletion.url is empty there.
      ...(chatCompletionSharedOriginUrl ? { CHAT_COMPLETION_ORIGIN_URL: chatCompletionSharedOriginUrl } : {}),
      // Brand name + marketing URL inlined into the client bundle at build time; no brand
      // fallback (issue #9310). Empty == client renders without a product name / external links.
      NEXT_PUBLIC_APP_NAME: process.env.APP_NAME || '',
      NEXT_PUBLIC_WEBSITE_URL: process.env.WEBSITE_URL || '',
      ...statusSiteWebEnvironment,
      // The origin THIS app is served at, read at build time by app/robots.ts and
      // app/sitemap.ts. Distinct from WEBSITE_URL (the marketing site) and from APP_URL
      // above, which resolves at deploy time and so cannot reach a force-static build.
      // Empty == no sitemap entries and no Sitemap: line, which is the correct output
      // for a stage that has not declared a canonical host.
      NEXT_PUBLIC_CANONICAL_ORIGIN: process.env.CANONICAL_ORIGIN || '',
      // Operator blog host for the optional blog-integration feature (open-core #9392). Inlined
      // into the client bundle AND read by the proxy CSP (apps/client/proxy.ts) at runtime; no
      // brand fallback. Empty == blog integration ships without a default host and the CSP omits it.
      NEXT_PUBLIC_BLOG_HOST: process.env.BLOG_HOST || '',
      // Share-footer theming (open-core #9392). SHARE_BUILTIN_LOGO=true opts into the project's own
      // inline wordmark on published share pages; a fork leaves it unset and gets a text wordmark of
      // its brand name. The SHARE_BRAND_* colors are optional palette overrides (default in source).
      NEXT_PUBLIC_SHARE_BUILTIN_LOGO: process.env.SHARE_BUILTIN_LOGO || '',
      NEXT_PUBLIC_SHARE_BRAND_NAVY: process.env.SHARE_BRAND_NAVY || '',
      NEXT_PUBLIC_SHARE_BRAND_LIME: process.env.SHARE_BRAND_LIME || '',
      NEXT_PUBLIC_SHARE_BRAND_ORANGE: process.env.SHARE_BRAND_ORANGE || '',
      // Account-tied brand logo for transactional emails; no brand fallback (issue #9306).
      // Empty == emails render without a logo. See getLogoUrl() in mailer/emailHelpers.
      LOGO_URL: process.env.LOGO_URL || '',
      // Personal `sst dev` stages serve files from the local dev proxy
      // (apps/client/pages/api/app-files/serve) instead of the shared CloudFront
      // router — this avoids the shared router's KVS routing-table growth. The
      // relative base resolves same-origin (localhost:3000). Deployed stages keep
      // the real distribution URL.
      NEXT_PUBLIC_CDN_URL: cdnUrlForLambdaEnv(),
      // GA4 only enabled on production — staging and preview environments are excluded to prevent
      // test traffic from polluting production analytics. The measurement ID is account-tied, so it
      // comes from the GA_MEASUREMENT_ID env var with no brand fallback (empty == analytics disabled).
      ...($app.stage === 'production' && process.env.GA_MEASUREMENT_ID
        ? { NEXT_PUBLIC_GA_MEASUREMENT_ID: process.env.GA_MEASUREMENT_ID }
        : {}),
      // A second GA4 property the app also reports to: the marketing site's, so that one property
      // holds the whole funnel from the ad click on the marketing site to sign_up and purchase
      // here (getGaMeasurementIds in apps/client/app/utils/gaConsentBootstrap.ts). Same rules as
      // GA_MEASUREMENT_ID: production only, account-tied, no brand fallback. It only rides
      // alongside GA_MEASUREMENT_ID, which stays the one switch for GA.
      ...($app.stage === 'production' && process.env.GA_MEASUREMENT_ID && process.env.GA_MARKETING_MEASUREMENT_ID
        ? { NEXT_PUBLIC_GA_MARKETING_MEASUREMENT_ID: process.env.GA_MARKETING_MEASUREMENT_ID }
        : {}),
      // Reddit ads pixel: production-only for the same reason as GA4 above, and account-tied with
      // no brand fallback (empty == pixel disabled). Consent-deferred loading + the signup
      // conversion event live in apps/client/app/utils/redditPixel.ts / signupConversion.ts.
      ...($app.stage === 'production' && process.env.REDDIT_PIXEL_ID
        ? { NEXT_PUBLIC_REDDIT_PIXEL_ID: process.env.REDDIT_PIXEL_ID }
        : {}),
      // Meta ads pixel: same production-only, account-tied, no-fallback rule as Reddit above.
      // Consent-deferred loading lives in apps/client/app/utils/metaPixel.ts, and the CSP hosts
      // it needs are allow-listed in apps/client/proxy.ts - a pixel id set without those is
      // blocked silently.
      ...($app.stage === 'production' && process.env.META_PIXEL_ID
        ? { NEXT_PUBLIC_META_PIXEL_ID: process.env.META_PIXEL_ID }
        : {}),
      // Apex the GA cookie is pinned to, so the marketing site and this app resolve
      // to ONE visitor across the subdomain hop. Env-only with no brand fallback
      // (the account-tied-id policy). Not production-gated - it only shapes a cookie
      // and is inert wherever GA is not injected.
      //
      // SET THIS CAREFULLY: the failure is asymmetric, not "unset vs slightly
      // better". `cookie_domain: 'auto'` self-heals - gtag walks up from the current
      // host and picks the broadest domain the browser will accept. An explicit pin
      // does not. Any value that is not a registrable suffix of the host serving the
      // app makes the browser reject the Set-Cookie outright: `_ga` never persists,
      // every hit becomes a new user, and measurement degrades FURTHER than the
      // 'auto' behaviour this replaces - silently, and in the direction nobody
      // checks. A typo or a stale value after a domain change costs more than
      // leaving it unset. Verify `_ga` is present on the serving host after setting.
      ...(process.env.GA_COOKIE_DOMAIN ? { NEXT_PUBLIC_GA_COOKIE_DOMAIN: process.env.GA_COOKIE_DOMAIN } : {}),
      ...providerFederation.environment,
    },
    // Warm pings keep up to this many environments alive, each with the server bundle loaded during init
    // (transform.server below). 20 covers a page-load fan-out (~12 concurrent calls) with headroom, ~$0.60/mo.
    warm: process.env.ENABLE_WARMING === 'true' || PRODUCTION_STAGES.includes($app.stage) ? 20 : 0,
    transform: {
      // Reserved concurrency on `dev` only. Reserved is also a hard ceiling; prod peaks ~319
      // concurrent with 0 throttles today, so capping at 150 would throttle into 429s. A sized
      // prod reservation needs an account-limit increase — deferred to a follow-up. (#9148)
      // `concurrency`/`logging` are not exposed on the Nextjs `server` prop (a narrow FunctionArgs subset),
      // so they must be applied via `transform.server`, which takes full FunctionArgs.
      server: args => {
        if ($app.stage === 'dev') {
          args.concurrency = { reserved: 150 };
        }
        // SST defaults the server log group to 1 month; bound it explicitly to limit retained request logs.
        args.logging = { retention: '1 week' };
        // The `environment` above also feeds `next build`, which inlines NEXT_PUBLIC_* values, so only the
        // Lambda drops the empty ones: every runtime reader treats an empty variable and an unset one alike,
        // and each dropped key is bytes back under the 4 KB environment limit.
        args.environment = $output(args.environment ?? {}).apply(withoutEmptyValues);
        // Sizes the Lambda's input environment, SST's own variables included, so an oversized one fails here
        // with the largest variables named, before AWS rejects the update with a bare byte count.
        args.transform = {
          ...args.transform,
          function: fnArgs => {
            fnArgs.environment = $output(fnArgs.environment ?? {}).apply(environment => {
              const verdict = checkLambdaEnvironmentSize('frontend server', environment.variables ?? {});
              if (verdict.status === 'over-limit') throw new Error(verdict.message);
              if (verdict.status === 'near-limit') console.warn(`::warning::${verdict.message}`);
              return environment;
            });
          },
        };
        // Reads the plain injection list, so it must run before the wrap below.
        if (!$dev && WEB_SERVER_IMAGE) packageServerAsImage(args);
        // Loads the OpenNext bundle during Lambda init, ahead of the warmer's early return. Skipped in
        // `sst dev`, where this transform also shapes SST's placeholder dev server, which has no index.mjs.
        if (!$dev) {
          args.injections = $output(args.injections ?? []).apply(injections => [
            ...injections,
            LOAD_SERVER_BUNDLE_IN_INIT,
          ]);
        }
      },
    },
    // Order the frontend deploy strictly AFTER the database migration Invocation (CI only). The
    // consent gate is fail-closed, so it must not serve traffic until the grandfather backfill
    // has run — otherwise existing users are transiently trapped on the /accept-policies interstitial.
    // migratorInvocation is undefined outside CI (no migration runs → nothing to wait on).
  },
  { dependsOn: migratorInvocation ? [migratorInvocation] : [] }
);

// Admin DLQ "View logs" reads each consumer's LoggingConfig. Granted on the exact subscriber ARNs:
// SST truncates or drops the app/stage prefix on long subscriber names, so no name pattern covers
// them, and '*' would expose every function's env vars. A managed policy keeps the ARN list out
// of the server role's inline policy size budget. Consumers subscribed outside core (premium
// overlays) are granted separately by infra/dlqConsumerLogs.ts after their infra has run.
export const dlqConsumerFunctionArns = [
  fabFileChunkQueueSubscription,
  fabFileVectorizeQueueSubscription,
  generationCallbackQueueSubscription,
  imageGenerationQueueSubscription,
  imageEditQueueSubscription,
  generationJobQueueSubscription,
  researchEngineQueueSubscription,
  whatsNewGenerationQueueSubscription,
  notebookCurationQueueSubscription,
  agentProactiveMessageQueueSubscription,
  slackExportQueueSubscription,
  githubWebhookQueueSubscription,
  webhookDeliveryQueueSubscription,
  callableFunctionCallQueueSubscription,
  questExportQueueSubscription,
  accountDataExportQueueSubscription,
  accountErasureQueueSubscription,
  publishThumbnailQueueSubscription,
  dataLakeCleanupQueueSubscription,
  dataLakeTaxonomyQueueSubscription,
  dataLakeResearchQueueSubscription,
  lakeMemoryQueueSubscription,
  riskEvidenceQueueSubscription,
  lakeInconsistencyModelQueueSubscription,
  driveLakeIngestQueueSubscription,
  driveDisconnectPurgeQueueSubscription,
  githubLakeIngestQueueSubscription,
  githubLakeRevokeQueueSubscription,
  deepAgentWakeQueueSubscription,
  sreFixQueueSubscription,
  sreJobQueueSubscription,
  overwatchAnalyticsQueueSubscription,
  bobRunQueueSubscription,
  libreoncologyAudioRenderQueueSubscription,
  generatedMediaPurgeQueueSubscription,
  emailBatchQueueSubscription,
  emailJobQueueSubscription,
  sesFeedbackQueueSubscription,
  emailParserQueueSubscription,
  emailAnalyzerQueueSubscription,
  agentContinuationQueueSubscription,
].flatMap(subscription => (subscription ? [subscription.nodes.function.arn] : []));

if (web.nodes.server) {
  const webRuntimePolicy = new aws.iam.Policy('WebServerStaticPolicy', {
    policy: aws.iam.getPolicyDocumentOutput({ statements: webRuntimePermissions }).json,
  });
  new aws.iam.RolePolicyAttachment('WebServerStaticPolicyAttachment', {
    role: web.nodes.server.nodes.role.name,
    policyArn: webRuntimePolicy.arn,
  });
  const webAdminInsightPolicy = new aws.iam.Policy('WebServerAdminInsightPolicy', {
    policy: aws.iam.getPolicyDocumentOutput({ statements: webAdminInsightPermissions }).json,
  });
  new aws.iam.RolePolicyAttachment('WebServerAdminInsightPolicyAttachment', {
    role: web.nodes.server.nodes.role.name,
    policyArn: webAdminInsightPolicy.arn,
  });
  const dlqConsumerLogsPolicy = new aws.iam.Policy('WebDlqConsumerLogsPolicy', {
    policy: aws.iam.getPolicyDocumentOutput({
      statements: [{ actions: ['lambda:GetFunctionConfiguration'], resources: dlqConsumerFunctionArns }],
    }).json,
  });
  new aws.iam.RolePolicyAttachment('WebDlqConsumerLogsPolicyAttachment', {
    role: web.nodes.server.nodes.role.name,
    policyArn: dlqConsumerLogsPolicy.arn,
  });
  // The admin DLQ listing reads a scheduled job's rule (state, schedule) to tell when a later run superseded it.
  // SST's prefixName (naming.ts) names a rule <app>-<stage>-<name>, truncating the app name (possibly to
  // nothing) or dropping it on long names; one exact prefix per form keeps other stages' rules out.
  const stageRulePrefixes = [
    $app.stage,
    ...Array.from({ length: $app.name.length + 1 }, (_, n) => `${$app.name.slice(0, n)}-${$app.stage}`),
  ];
  const stageRuleArns = stageRulePrefixes.map(
    prefix =>
      $interpolate`arn:${aws.getPartitionOutput().partition}:events:${aws.getRegionOutput().name}:${aws.getCallerIdentityOutput().accountId}:rule/${prefix}-*`
  );
  const dlqScheduleRulePolicy = new aws.iam.Policy('WebDlqScheduleRulePolicy', {
    policy: aws.iam.getPolicyDocumentOutput({
      statements: [{ actions: ['events:DescribeRule', 'events:ListTargetsByRule'], resources: stageRuleArns }],
    }).json,
  });
  new aws.iam.RolePolicyAttachment('WebDlqScheduleRulePolicyAttachment', {
    role: web.nodes.server.nodes.role.name,
    policyArn: dlqScheduleRulePolicy.arn,
  });
}

if (web.nodes.server && !runsScheduledJobs) {
  const statusProductTokenPolicy = new aws.iam.Policy('WebStatusProductTokenPolicy', {
    policy: aws.iam.getPolicyDocumentOutput({ statements: statusProbeAccess.productTokenReads }).json,
  });
  new aws.iam.RolePolicyAttachment('WebStatusProductTokenPolicyAttachment', {
    role: web.nodes.server.nodes.role.name,
    policyArn: statusProductTokenPolicy.arn,
  });
}
