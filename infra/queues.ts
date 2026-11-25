import {
  appFilesBucket,
  fabFileBucket,
  generatedImagesBucket,
  historyImportBucket,
  publishedArtifactsBucket,
  slackExportBucket,
} from './buckets';
import {
  DEFAULT_LAMBDA_ENVIRONMENT,
  SINGLE_RECORD_BATCH,
  TEST_GENERATION_PROVIDER_ENVIRONMENT,
  isPreviewStage,
} from './constants';
import { subscribeUnlessPreview } from './previewQueueConsumers';
import { CALLABLE_FUNCTION_CALL_CONSUMER_MAX_CONCURRENCY } from '../packages/server-utils/src/callableFunctions/runtimeLimits';
import { imageProcessor } from './imageProcessor';
import {
  buildQueuePair,
  contributedQueuePairOptions,
  describeDroppedContributions,
  partitionContributedQueues,
  reservedQueueNames,
  type ContributedQueueSpec,
} from '@bike4mind/infra';
import { allSecrets } from './secrets';
import * as generatedInfraResources from './premium-generated/infraResources.generated';
import { websocketApi } from './websocket';
import { lambdaVpc } from './vpc';
import { eventBus } from './bus';
import { mcpHandler } from './mcp';
import { appUrlForLambdaEnv, cdnUrlForLambdaEnv, router, routerDistributionId } from './router';
import { searxngUrl } from './searxng';
import { mailBodyEnvironment, mailBodyPutPermission } from './mailBodyOffload';
import { callableFunctionDataForEraser } from './callableFunctionData';
import { callableFunctionRuntimeForCallers } from './callableFunctionRuntime';

// Data Lake Taxonomy Analysis Queue - declared before the chunk/vectorize queues below
// because both of those Lambdas now need to link it too (finalizeBatchIfComplete, which they
// call, enqueues taxonomy analysis as a backstop - see the fuller comment further down where
// the queue's own subscription is wired).
const dataLakeTaxonomyQueueDLQ = new sst.aws.Queue('dataLakeTaxonomyQueueDLQ', {});
const dataLakeTaxonomyQueue = new sst.aws.Queue('dataLakeTaxonomyQueue', {
  visibilityTimeout: '6 minutes',
  dlq: {
    queue: dataLakeTaxonomyQueueDLQ.arn,
    retry: 2, // LLM calls cost money; the stuck-job reconciler is the backstop for the rest.
  },
});

// Data Lake Research Run Queue (#1682 producer). One message per user-triggered run: a web search,
// an LLM relevance judgment per hit, a fetch per survivor, and a proposal write. retry: 1 - lower
// than any sibling, and deliberately so. The run row is claimed with a compare-and-set on `queued`
// and settled `failed` by the handler's own catch, so a redelivery can only ever find nothing to
// claim; the single retry exists for a message that failed BEFORE the claim landed.
const dataLakeResearchQueueDLQ = new sst.aws.Queue('dataLakeResearchQueueDLQ', {});
const dataLakeResearchQueue = new sst.aws.Queue('dataLakeResearchQueue', {
  // Must exceed the handler's 10-minute timeout below, or SQS redelivers while the run is in flight.
  visibilityTimeout: '12 minutes',
  dlq: {
    queue: dataLakeResearchQueueDLQ.arn,
    retry: 1,
  },
});

// Lake Memory Extraction Queue (#1440 producer). Declared up here alongside taxonomy because the chunk
// and vectorize Lambdas must link it too: finalizeBatchIfComplete (which they call) enqueues lake
// memory extraction, so it needs Resource.lakeMemoryQueue.url. Full-lake LLM extraction, so retry: 2
// like taxonomy (a dropped run is re-covered by the next finalize's whole-lake re-scan).
const lakeMemoryQueueDLQ = new sst.aws.Queue('lakeMemoryQueueDLQ', {});
const lakeMemoryQueue = new sst.aws.Queue('lakeMemoryQueue', {
  // Must exceed the handler's 10-minute timeout (below), or SQS redelivers the message while the run
  // is still in flight and a duplicate extraction runs concurrently.
  visibilityTimeout: '12 minutes',
  dlq: {
    queue: lakeMemoryQueueDLQ.arn,
    retry: 2,
  },
});

// Account behavioral risk evidence. Fed by direct refresh sends (web/API function, the signupRiskSweep
// cron) and by completion messages the app bus rule transforms from completion.completed events
// (infra/eventBus.ts). Visibility timeout must exceed the 2-minute handler timeout below.
const riskEvidenceQueueDLQ = new sst.aws.Queue('riskEvidenceQueueDLQ', {});
const riskEvidenceQueue = new sst.aws.Queue('riskEvidenceQueue', {
  visibilityTimeout: '3 minutes',
  dlq: {
    queue: riskEvidenceQueueDLQ.arn,
    retry: 3,
  },
});

// Model-driven lake inconsistency detection (#3057). Reads a lake's documents through an LLM to find
// contradictions no pattern rule can see. Off the request path because the pass makes several
// sequential LLM calls and cannot fit the frontend Lambda's 60s budget. retry: 2 like lake memory -
// the findings write is an upsert keyed on (lakeId, detector, kind, subject), so a redelivery
// re-asserts rows rather than duplicating them, which makes a retry safe.
const lakeInconsistencyModelQueueDLQ = new sst.aws.Queue('lakeInconsistencyModelQueueDLQ', {});
const lakeInconsistencyModelQueue = new sst.aws.Queue('lakeInconsistencyModelQueue', {
  // Must exceed the handler's 10-minute timeout (below) or SQS redelivers mid-run and a duplicate
  // run bills the same LLM work concurrently.
  visibilityTimeout: '12 minutes',
  dlq: {
    queue: lakeInconsistencyModelQueueDLQ.arn,
    retry: 2,
  },
});

// Google Drive -> data lake ingest (#1589). Walks a connected Drive folder, fetches/exports each
// file, and lands bytes in fabFileBucket for the existing chunk/vectorize pipeline. Long ingest, so
// a generous timeout; idempotent by driveFileId, so a dropped run is safe to retry.
const driveLakeIngestQueueDLQ = new sst.aws.Queue('driveLakeIngestQueueDLQ', {});
const driveLakeIngestQueue = new sst.aws.Queue('driveLakeIngestQueue', {
  // Must exceed the handler's 10-minute timeout (below) or SQS redelivers mid-run.
  visibilityTimeout: '12 minutes',
  dlq: {
    queue: driveLakeIngestQueueDLQ.arn,
    retry: 2,
  },
});

// GitHub repository -> data lake ingest. Same shape as driveLakeIngestQueue: long ingest, self re-enqueue.
const githubLakeIngestQueueDLQ = new sst.aws.Queue('githubLakeIngestQueueDLQ', {});
const githubLakeIngestQueue = new sst.aws.Queue('githubLakeIngestQueue', {
  // Must exceed the handler's 10-minute timeout (below) or SQS redelivers mid-run.
  visibilityTimeout: '12 minutes',
  dlq: {
    queue: githubLakeIngestQueueDLQ.arn,
    retry: 2,
  },
});

// GitHub data-lake connection teardown -> purge and release it. Fed when the App's access is revoked
// (pages/api/webhooks/github/lake.ts) and when a user disconnects (DELETE github-connection). SQS is
// the retry: GitHub never redelivers on its own, and a live sync makes the purge 409.
const githubLakeRevokeQueueDLQ = new sst.aws.Queue('githubLakeRevokeQueueDLQ', {});
const githubLakeRevokeQueue = new sst.aws.Queue('githubLakeRevokeQueue', {
  // Must exceed the handler's 10-minute timeout (below) or SQS redelivers mid-run. The purge runs in
  // slices that re-enqueue (REVOKE_PURGE_SLICE_SIZE, githubLakeConnection.ts), and a run cut off by
  // the timeout still resumes on the next receive: the connection stays disabled and the purge
  // re-finds only the files still left.
  visibilityTimeout: '12 minutes',
  dlq: {
    queue: githubLakeRevokeQueueDLQ.arn,
    // The last of 7 receives starts at (7 - 1) x 12 = 72 min, past the point a sync claim goes stale
    // (CHAINED_SYNC_CLAIM_STALE_MS, 60 min, OrgGitHubLakeConnectionModel.ts), but not a live sync that
    // keeps renewing its claim: that one dead-letters unpurged, and the DLQ alarm (dlqAlarms.ts) is the
    // prompt to redrive it.
    retry: 7,
  },
});

// FabFile Vectorize Queue
const fabFileVectorizeQueueDLQ = new sst.aws.Queue('fabFileVectorizeQueueDLQ', {});
const fabFileVectorizeQueue = new sst.aws.Queue('fabFileVectorizeQueue', {
  visibilityTimeout: '6 minutes',
  dlq: {
    queue: fabFileVectorizeQueueDLQ.arn,
    retry: 3,
  },
});
const fabFileVectorizeQueueSubscription = fabFileVectorizeQueue.subscribe(
  {
    handler: 'apps/workers/src/queueHandlers/fabFileVectorize.dispatch',
    runtime: 'nodejs24.x',
    timeout: '5 minutes',
    vpc: lambdaVpc,
    // dataLakeTaxonomyQueue + lakeMemoryQueue: finalizeBatchIfComplete (called from this handler)
    // enqueues taxonomy analysis and lake memory extraction, which need their queue URLs.
    // eventBus: the data lake spend notice is queued as an email.send event.
    link: [
      ...allSecrets,
      websocketApi,
      fabFileBucket,
      generatedImagesBucket,
      appFilesBucket,
      dataLakeTaxonomyQueue,
      lakeMemoryQueue,
      eventBus,
    ],
    environment: {
      ...mailBodyEnvironment(appFilesBucket),
      ...DEFAULT_LAMBDA_ENVIRONMENT,
    },
    permissions: [
      mailBodyPutPermission(appFilesBucket),
      {
        actions: ['bedrock:InvokeModel'],
        resources: ['*'],
      },
      // Batch-completion metric (Lumina5/DataLakeBatch) is emitted from finalizeBatchIfComplete,
      // which runs in this handler; without this grant the emit silently AccessDenies.
      {
        actions: ['cloudwatch:PutMetricData'],
        resources: ['*'],
      },
    ],
    // Only set reserved concurrency on production/dev to avoid exhausting account limits on PR stages
    concurrency: ['production', 'dev'].includes($app.stage)
      ? {
          // Limit concurrency to prevent rate limit spikes
          // Max 10 concurrent Lambda executions = max ~10-20 parallel embedding API calls
          // Queue will buffer excess load automatically
          reserved: 10,
        }
      : undefined,
    copyFiles: [
      {
        from: 'apps/client/node_modules/tiktoken/tiktoken_bg.wasm',
        to: 'tiktoken_bg.wasm',
      },
    ],
  },
  {
    // Handler is single-record (reads event.Records[0]); pin batch size to 1 so
    // multi-record deliveries can't silently drop the un-read records. Matches
    // sreJobQueue / overwatchAnalyticsQueue below. partialResponses: a retryable spend-gate
    // (rate window) denial is handed back as a batch item failure rather than thrown, so it
    // retries without an Invoke Error (see returnRecordForRedelivery).
    batch: { size: 1, partialResponses: true },
  }
);

// FabFile Chunk Queue
const fabFileChunkQueueDLQ = new sst.aws.Queue('fabFileChunkQueueDLQ', {});
const fabFileChunkQueue = new sst.aws.Queue('fabFileChunkQueue', {
  visibilityTimeout: '60 minutes',
  dlq: {
    queue: fabFileChunkQueueDLQ.arn,
    retry: 3,
  },
});
const fabFileChunkQueueSubscription = fabFileChunkQueue.subscribe(
  {
    handler: 'apps/workers/src/queueHandlers/fabFileChunk.dispatch',
    runtime: 'nodejs24.x',
    timeout: '13 minutes',
    vpc: lambdaVpc,
    // dataLakeTaxonomyQueue + lakeMemoryQueue: finalizeBatchIfComplete (called from this handler)
    // enqueues taxonomy analysis and lake memory extraction, which need their queue URLs.
    link: [
      ...allSecrets,
      websocketApi,
      fabFileVectorizeQueue,
      fabFileBucket,
      generatedImagesBucket,
      appFilesBucket,
      dataLakeTaxonomyQueue,
      lakeMemoryQueue,
    ],
    environment: {
      ...DEFAULT_LAMBDA_ENVIRONMENT,
    },
    // Batch-completion metric (Lumina5/DataLakeBatch) is emitted from finalizeBatchIfComplete,
    // which runs in this handler; without this grant the emit silently AccessDenies.
    permissions: [
      {
        actions: ['cloudwatch:PutMetricData'],
        resources: ['*'],
      },
    ],
    copyFiles: [
      {
        from: 'apps/client/node_modules/tiktoken/tiktoken_bg.wasm',
        to: 'tiktoken_bg.wasm',
      },
    ],
  },
  {
    // Handler is single-record (reads event.Records[0]); pin batch size to 1 so
    // multi-record deliveries can't silently drop the un-read records. Matches
    // sreJobQueue / overwatchAnalyticsQueue below.
    batch: { size: 1 },
  }
);

// FabFile Moderation DLQ — this Lambda is invoked directly and asynchronously by S3
// (bucket.notify(), not an sst.aws.Queue subscription), so failure visibility can't use
// the `queue.subscribe()` dlq/retry pattern used everywhere else in this file. Instead we
// attach this queue as the Lambda's native async-invocation dead-letter target via
// `transform.function.deadLetterConfig` below: after Lambda's built-in async retries
// (2 retries) are exhausted, it writes the original S3 event payload here so a transient
// Rekognition/moderation failure is no longer silently dropped.
const fabFileModerationDLQ = new sst.aws.Queue('fabFileModerationDLQ', {});
const fabFileBucketNotification = fabFileBucket.notify({
  notifications: [
    {
      name: 'uploadComplete',
      function: {
        handler: 'apps/workers/src/s3/objectCreated.func',
        runtime: 'nodejs24.x',
        // Animated images are moderated frame by frame (up to 60 frames), which can exceed the default 20s/1024 MB.
        timeout: '2 minutes',
        memory: '2048 MB',
        // eventBus: a recorded moderation incident queues its reviewer alert as an email.send event.
        link: [...allSecrets, websocketApi, fabFileChunkQueue, fabFileBucket, eventBus],
        permissions: [
          mailBodyPutPermission(appFilesBucket),
          { actions: ['rekognition:DetectModerationLabels'], resources: ['*'] },
          // Required for Lambda's async-invoke failure mechanism to deliver the failed
          // event to the DLQ — AWS Lambda uses the function's own execution role to send.
          { actions: ['sqs:SendMessage'], resources: [fabFileModerationDLQ.arn] },
        ],
        vpc: lambdaVpc,
        environment: {
          ...mailBodyEnvironment(appFilesBucket),
          ...DEFAULT_LAMBDA_ENVIRONMENT,
        },
        transform: {
          // sst.aws.Function has no first-party `dlq`/destinations prop for async invoke
          // failures (unlike sst.aws.Cron's `dlq`), so the underlying aws.lambda.Function's
          // native deadLetterConfig is set directly via transform.function.
          function: {
            deadLetterConfig: {
              targetArn: fabFileModerationDLQ.arn,
            },
          },
        },
      },
      events: ['s3:ObjectCreated:*'],
    },
  ],
});

// Generation Callback Queue - declared before the image/video generation queues below because
// their subscriptions (and the quest-timeout sweep cron) need to link it too: each enqueues a
// signed HTTPS completion callback here after a job settles, for delivery to API-key callers.
const generationCallbackQueueDLQ = new sst.aws.Queue('generationCallbackQueueDLQ', {
  transform: {
    queue: {
      kmsMasterKeyId: 'alias/aws/sqs', // Encrypt payloads (carries the caller's callback URL)
      messageRetentionSeconds: 1209600, // 14 days for forensics investigation
    },
  },
});
const generationCallbackQueue = new sst.aws.Queue('generationCallbackQueue', {
  visibilityTimeout: '2 minutes', // 30s Lambda timeout + safety margin for retries
  dlq: {
    queue: generationCallbackQueueDLQ.arn,
    retry: 5, // Industry standard: 5 retries with exponential backoff
  },
  transform: {
    queue: {
      kmsMasterKeyId: 'alias/aws/sqs', // Encrypt payloads (carries the caller's callback URL)
    },
  },
});
const generationCallbackQueueSubscription = generationCallbackQueue.subscribe(
  {
    handler: 'apps/workers/src/queueHandlers/generationCallback.dispatch',
    runtime: 'nodejs24.x',
    timeout: '30 seconds', // HTTP delivery timeout (10s per attempt + overhead)
    vpc: lambdaVpc,
    // The callback body mirrors GET /api/quests/{id}, whose `files[].url` are presigned against the generated bucket.
    link: [...allSecrets, generatedImagesBucket],
    environment: DEFAULT_LAMBDA_ENVIRONMENT,
    permissions: [
      {
        actions: ['cloudwatch:PutMetricData'],
        resources: ['*'],
      },
    ],
    concurrency: ['production', 'dev'].includes($app.stage)
      ? {
          reserved: 10,
        }
      : undefined,
  },
  SINGLE_RECORD_BATCH
);

// Image Generation Queue
const imageGenerationDLQ = new sst.aws.Queue('imageGenerationDLQ', {});
const imageGenerationQueue = new sst.aws.Queue('imageGenerationQueue', {
  visibilityTimeout: '11 minutes',
  dlq: {
    queue: imageGenerationDLQ.arn,
    retry: 3,
  },
});
const imageGenerationQueueSubscription = imageGenerationQueue.subscribe(
  {
    handler: 'apps/workers/src/queueHandlers/imageGeneration.dispatch',
    runtime: 'nodejs24.x',
    timeout: '10 minutes',
    vpc: lambdaVpc,
    link: [
      ...allSecrets,
      websocketApi,
      generatedImagesBucket,
      fabFileBucket,
      appFilesBucket,
      imageProcessor,
      eventBus,
      generationCallbackQueue,
    ],
    environment: {
      ...mailBodyEnvironment(appFilesBucket),
      ...DEFAULT_LAMBDA_ENVIRONMENT,
    },
    permissions: [
      mailBodyPutPermission(appFilesBucket),
      {
        actions: ['bedrock:*'],
        resources: ['*'],
      },
      {
        actions: ['rekognition:DetectModerationLabels'],
        resources: ['*'],
      },
    ],
    copyFiles: [
      {
        from: 'apps/client/node_modules/tiktoken/tiktoken_bg.wasm',
        to: 'tiktoken_bg.wasm',
      },
    ],
  },
  SINGLE_RECORD_BATCH
);

// Image Edit Queue
const imageEditDLQ = new sst.aws.Queue('imageEditDLQ', {});
const imageEditQueue = new sst.aws.Queue('imageEditQueue', {
  visibilityTimeout: '11 minutes',
  dlq: {
    queue: imageEditDLQ.arn,
    retry: 3,
  },
});
const imageEditQueueSubscription = imageEditQueue.subscribe(
  {
    handler: 'apps/workers/src/queueHandlers/imageEdit.dispatch',
    runtime: 'nodejs24.x',
    timeout: '10 minutes',
    vpc: lambdaVpc,
    link: [
      ...allSecrets,
      websocketApi,
      generatedImagesBucket,
      fabFileBucket,
      appFilesBucket,
      imageProcessor,
      eventBus,
      generationCallbackQueue,
    ],
    environment: {
      ...mailBodyEnvironment(appFilesBucket),
      ...DEFAULT_LAMBDA_ENVIRONMENT,
    },
    permissions: [
      mailBodyPutPermission(appFilesBucket),
      {
        actions: ['bedrock:*'],
        resources: ['*'],
      },
      {
        actions: ['rekognition:DetectModerationLabels'],
        resources: ['*'],
      },
    ],
    copyFiles: [
      {
        from: 'apps/client/node_modules/tiktoken/tiktoken_bg.wasm',
        to: 'tiktoken_bg.wasm',
      },
    ],
  },
  SINGLE_RECORD_BATCH
);

const researchEngineQueueDLQ = new sst.aws.Queue('researchEngineQueueDLQ', {});
const researchEngineQueue = new sst.aws.Queue('researchEngineQueue', {
  visibilityTimeout: '15 minutes',
  dlq: {
    queue: researchEngineQueueDLQ.arn,
    retry: 3,
  },
});

const researchEngineQueueSubscription = researchEngineQueue.subscribe(
  {
    handler: 'apps/workers/src/queueHandlers/researchEngineQueue.dispatch',
    runtime: 'nodejs24.x',
    vpc: lambdaVpc,
    timeout: '15 minutes',
    link: [...allSecrets, fabFileBucket, websocketApi, generatedImagesBucket, researchEngineQueue, eventBus],
    environment: {
      ...DEFAULT_LAMBDA_ENVIRONMENT,
    },
    permissions: [
      {
        actions: ['bedrock:*'],
        resources: ['*'],
      },
    ],
    copyFiles: [
      {
        from: 'apps/client/node_modules/tiktoken/tiktoken_bg.wasm',
        to: 'tiktoken_bg.wasm',
      },
    ],
  },
  SINGLE_RECORD_BATCH
);

// Release notes and What's New highlights queue. Messages carry a `kind` that whatsNewJob.dispatch routes on.
// Keeps the retired What's New generator's resource names: the release workflow holds this queue's URL in an external secret.
const whatsNewGenerationQueueDLQ = new sst.aws.Queue('whatsNewGenerationQueueDLQ', {
  transform: {
    queue: {
      kmsMasterKeyId: 'alias/aws/sqs', // Enable SQS encryption
      messageRetentionSeconds: 1209600, // 14 days - extended retention for forensics investigation
    },
  },
});
const whatsNewGenerationQueue = new sst.aws.Queue('whatsNewGenerationQueue', {
  visibilityTimeout: '8 minutes', // 3-minute safety margin over Lambda 5-min timeout
  dlq: {
    queue: whatsNewGenerationQueueDLQ.arn,
    retry: 3,
  },
  transform: {
    queue: {
      kmsMasterKeyId: 'alias/aws/sqs', // Enable SQS encryption
    },
  },
});
const whatsNewGenerationQueueSubscription = subscribeUnlessPreview(
  isPreviewStage,
  'whatsNewGenerationQueue',
  whatsNewGenerationQueue,
  {
    handler: 'apps/workers/src/queueHandlers/whatsNewJob.dispatch',
    timeout: '5 minutes',
    vpc: lambdaVpc,
    link: [...allSecrets, websocketApi],
    environment: {
      ...DEFAULT_LAMBDA_ENVIRONMENT,
    },
    permissions: [
      {
        actions: ['bedrock:InvokeModel', 'bedrock:InvokeModelWithResponseStream'],
        resources: [
          'arn:aws:bedrock:*:*:foundation-model/anthropic.claude-*',
          'arn:aws:bedrock:*:*:foundation-model/amazon.*',
          'arn:aws:bedrock:*:*:inference-profile/anthropic.claude-*',
          'arn:aws:bedrock:*:*:inference-profile/us.anthropic.claude-*',
          'arn:aws:bedrock:*:*:inference-profile/global.anthropic.claude-*',
        ],
      },
      {
        actions: ['cloudwatch:PutMetricData'],
        resources: ['*'],
      },
    ],
    copyFiles: [
      {
        from: 'apps/client/node_modules/tiktoken/tiktoken_bg.wasm',
        to: 'tiktoken_bg.wasm',
      },
    ],
  },
  SINGLE_RECORD_BATCH
);

// Notebook Curation Queue
const notebookCurationQueueDLQ = new sst.aws.Queue('notebookCurationQueueDLQ', {});
const notebookCurationQueue = new sst.aws.Queue('notebookCurationQueue', {
  visibilityTimeout: '15 minutes',
  dlq: {
    queue: notebookCurationQueueDLQ.arn,
    retry: 3,
  },
});
const notebookCurationQueueSubscription = notebookCurationQueue.subscribe(
  {
    handler: 'apps/workers/src/queueHandlers/notebookCuration.dispatch',
    runtime: 'nodejs24.x',
    timeout: '10 minutes',
    vpc: lambdaVpc,
    link: [...allSecrets, websocketApi, eventBus, fabFileBucket, generatedImagesBucket, appFilesBucket],
    environment: {
      ...DEFAULT_LAMBDA_ENVIRONMENT,
    },
    permissions: [
      {
        actions: ['bedrock:*'],
        resources: ['*'],
      },
    ],
  },
  SINGLE_RECORD_BATCH
);

// Agent Proactive Message Queue
const agentProactiveMessageQueueDLQ = new sst.aws.Queue('agentProactiveMessageQueueDLQ', {});
const agentProactiveMessageQueue = new sst.aws.Queue('agentProactiveMessageQueue', {
  visibilityTimeout: '11 minutes',
  dlq: {
    queue: agentProactiveMessageQueueDLQ.arn,
    retry: 3,
  },
});
const agentProactiveMessageQueueSubscription = subscribeUnlessPreview(
  isPreviewStage,
  'agentProactiveMessageQueue',
  agentProactiveMessageQueue,
  {
    handler: 'apps/workers/src/queueHandlers/agentProactiveMessage.dispatch',
    runtime: 'nodejs24.x',
    timeout: '10 minutes',
    vpc: lambdaVpc,
    link: [...allSecrets, websocketApi, fabFileBucket, generatedImagesBucket, appFilesBucket, eventBus],
    environment: {
      ...mailBodyEnvironment(appFilesBucket),
      ...DEFAULT_LAMBDA_ENVIRONMENT,
    },
    permissions: [
      mailBodyPutPermission(appFilesBucket),
      {
        actions: ['bedrock:*'],
        resources: ['*'],
      },
      // This handler wires imageGenerateStorage and runs image_generation/edit_image tools
      // (closes an agent-tool moderation bypass).
      {
        actions: ['rekognition:DetectModerationLabels'],
        resources: ['*'],
      },
      {
        // generateAndSend resolves the agent's pinned model, which emits
        // Lumina5/ModelSunset. PutMetricData takes no resource scope.
        actions: ['cloudwatch:PutMetricData'],
        resources: ['*'],
      },
    ],
    copyFiles: [
      {
        from: 'apps/client/node_modules/tiktoken/tiktoken_bg.wasm',
        to: 'tiktoken_bg.wasm',
      },
    ],
  },
  SINGLE_RECORD_BATCH
);

// GitHub Webhook Processing Queue
// Handles async processing of GitHub webhook events
const githubWebhookQueueDLQ = new sst.aws.Queue('githubWebhookQueueDLQ', {
  transform: {
    queue: {
      kmsMasterKeyId: 'alias/aws/sqs', // Encrypt webhook payloads (may contain sensitive GitHub data)
      messageRetentionSeconds: 1209600, // 14 days for forensics investigation
    },
  },
});
const githubWebhookQueue = new sst.aws.Queue('githubWebhookQueue', {
  visibilityTimeout: '5 minutes', // Handler timeout (1 min) + safety margin for cold starts/clock skew
  dlq: {
    queue: githubWebhookQueueDLQ.arn,
    retry: 3,
  },
  transform: {
    queue: {
      kmsMasterKeyId: 'alias/aws/sqs', // Encrypt webhook payloads
    },
  },
});
const githubWebhookQueueSubscription = subscribeUnlessPreview(
  isPreviewStage,
  'githubWebhookQueue',
  githubWebhookQueue,
  {
    handler: 'apps/workers/src/queueHandlers/githubWebhook.dispatch',
    runtime: 'nodejs24.x',
    timeout: '1 minute', // Fast processing for webhooks
    vpc: lambdaVpc,
    link: [...allSecrets, websocketApi, fabFileBucket, generatedImagesBucket, appFilesBucket, mcpHandler],
    environment: {
      ...DEFAULT_LAMBDA_ENVIRONMENT,
    },
    permissions: [
      {
        actions: ['sqs:ReceiveMessage', 'sqs:DeleteMessage', 'sqs:GetQueueAttributes'],
        resources: [githubWebhookQueue.arn],
      },
    ],
    // Only set reserved concurrency on production/dev to avoid exhausting account limits on PR stages
    concurrency: ['production', 'dev'].includes($app.stage)
      ? {
          // Limit concurrency to prevent unbounded executions during webhook storms
          // Max 10 concurrent Lambda executions - queue will buffer excess load
          reserved: 10,
        }
      : undefined,
  },
  SINGLE_RECORD_BATCH
);

// Webhook Delivery Queue
// Handles async HTTP delivery of webhooks to subscriber endpoints with retry logic
const webhookDeliveryQueueDLQ = new sst.aws.Queue('webhookDeliveryQueueDLQ', {
  transform: {
    queue: {
      kmsMasterKeyId: 'alias/aws/sqs', // Encrypt payloads (contains user webhook data)
      messageRetentionSeconds: 1209600, // 14 days for forensics investigation
    },
  },
});
const webhookDeliveryQueue = new sst.aws.Queue('webhookDeliveryQueue', {
  visibilityTimeout: '2 minutes', // 30s Lambda timeout + safety margin for retries
  dlq: {
    queue: webhookDeliveryQueueDLQ.arn,
    retry: 5, // Industry standard: 5 retries with exponential backoff
  },
  transform: {
    queue: {
      kmsMasterKeyId: 'alias/aws/sqs', // Encrypt webhook payloads
    },
  },
});
const webhookDeliveryQueueSubscription = subscribeUnlessPreview(
  isPreviewStage,
  'webhookDeliveryQueue',
  webhookDeliveryQueue,
  {
    handler: 'apps/workers/src/queueHandlers/webhookDelivery.dispatch',
    runtime: 'nodejs24.x',
    timeout: '30 seconds', // HTTP delivery timeout (10s per attempt + overhead)
    vpc: lambdaVpc,
    link: [...allSecrets, websocketApi],
    environment: {
      ...DEFAULT_LAMBDA_ENVIRONMENT,
    },
    permissions: [
      {
        actions: ['cloudwatch:PutMetricData'],
        resources: ['*'],
      },
    ],
    // Higher throughput for webhook delivery - 20 concurrent Lambda executions
    concurrency: ['production', 'dev'].includes($app.stage)
      ? {
          reserved: 20,
        }
      : undefined,
  },
  SINGLE_RECORD_BATCH
);

// Slack Export Queue
// Handles async export of large Slack channels to S3
const slackExportQueueDLQ = new sst.aws.Queue('slackExportQueueDLQ', {
  transform: {
    queue: {
      messageRetentionSeconds: 1209600, // 14 days for debugging failed exports
    },
  },
});
const slackExportQueue = new sst.aws.Queue('slackExportQueue', {
  visibilityTimeout: '16 minutes', // 1 minute buffer over Lambda timeout
  dlq: {
    queue: slackExportQueueDLQ.arn,
    retry: 2, // Only retry twice - exports are expensive
  },
});
const slackExportQueueSubscription = subscribeUnlessPreview(
  isPreviewStage,
  'slackExportQueue',
  slackExportQueue,
  {
    handler: 'apps/workers/src/queueHandlers/slackExport.dispatch',
    runtime: 'nodejs24.x',
    timeout: '15 minutes', // Maximum Lambda timeout for large exports
    memory: '1024 MB', // More memory for processing large message sets
    vpc: lambdaVpc,
    link: [...allSecrets, websocketApi, slackExportBucket],
    environment: {
      ...DEFAULT_LAMBDA_ENVIRONMENT,
    },
    // Only set reserved concurrency on production/dev to avoid exhausting account limits on PR stages
    concurrency: ['production', 'dev'].includes($app.stage)
      ? {
          // Limit concurrency to prevent Slack rate limit issues
          // Max 5 concurrent exports = manageable API load
          reserved: 5,
        }
      : undefined,
  },
  SINGLE_RECORD_BATCH
);

// Asynchronous callable function calls queued by POST /api/v1/functions/{id}/invoke with mode async. The job carries
// only the call id; the handler claims the call once, so a redelivery never runs the guest twice.
const callableFunctionCallQueueDLQ = new sst.aws.Queue('callableFunctionCallQueueDLQ', {});
const callableFunctionCallQueue = new sst.aws.Queue('callableFunctionCallQueue', {
  // With retry 2 the one redelivery lands this long after receive; 5 minutes of slack past the consumer's
  // timeout keeps it after claim + 900 s, so a live call is never handed on and a dead one is always settled.
  visibilityTimeout: '20 minutes',
  dlq: {
    queue: callableFunctionCallQueueDLQ.arn,
    retry: 2,
  },
});
const callableFunctionCallQueueSubscription = subscribeUnlessPreview(
  isPreviewStage,
  'callableFunctionCallQueue',
  callableFunctionCallQueue,
  {
    handler: 'apps/workers/src/queueHandlers/callableFunctionCall.dispatch',
    runtime: 'nodejs24.x',
    // CALLABLE_FUNCTION_CALL_CONSUMER_TIMEOUT_SECONDS in packages/server-utils/src/callableFunctions/runtimeLimits.ts.
    timeout: '15 minutes',
    memory: '512 MB',
    vpc: lambdaVpc,
    link: [...allSecrets],
    environment: {
      ...DEFAULT_LAMBDA_ENVIRONMENT,
      ...callableFunctionRuntimeForCallers.environment,
    },
    permissions: [...callableFunctionRuntimeForCallers.permissions],
  },
  {
    ...SINGLE_RECORD_BATCH,
    // Caps pollers instead of reserving concurrency: a throttled consumer would return the job unclaimed and spend
    // one of its two receives, sending a call that never ran to the dead-letter queue.
    transform: {
      eventSourceMapping: { scalingConfig: { maximumConcurrency: CALLABLE_FUNCTION_CALL_CONSUMER_MAX_CONCURRENCY } },
    },
  }
);

// Quest Export Queue
// Runs organization feedback summaries (orgFeedbackSummary.ts). The QuestMaster plan ZIP export it
// was created for is retired; the handler discards a stray message of that shape.
const questExportQueueDLQ = new sst.aws.Queue('questExportQueueDLQ', {});
const questExportQueue = new sst.aws.Queue('questExportQueue', {
  visibilityTimeout: '11 minutes',
  dlq: {
    queue: questExportQueueDLQ.arn,
    retry: 2,
  },
});
const questExportQueueSubscription = subscribeUnlessPreview(
  isPreviewStage,
  'questExportQueue',
  questExportQueue,
  {
    handler: 'apps/workers/src/queueHandlers/questExport.dispatch',
    runtime: 'nodejs24.x',
    timeout: '10 minutes',
    memory: '1024 MB',
    vpc: lambdaVpc,
    link: [...allSecrets, websocketApi, fabFileBucket, generatedImagesBucket, appFilesBucket],
    environment: {
      ...DEFAULT_LAMBDA_ENVIRONMENT,
      // Recognizes `<cdnUrl>/generated/<key>` image URLs embedded in exported plans.
      NEXT_PUBLIC_CDN_URL: cdnUrlForLambdaEnv(),
    },
    permissions: [
      {
        actions: ['bedrock:InvokeModel'],
        resources: ['*'],
      },
    ],
  },
  SINGLE_RECORD_BATCH
);

// Billing emits that the ingest endpoint still refused after retries land here as raw events (see
// packages/server-utils/src/analytics/emitDeadLetter.ts). No consumer: an operator replays them into
// overwatchAnalyticsQueue from the admin Dead letters page, safe because that consumer dedups on eventId.
const overwatchAnalyticsEmitDLQ = new sst.aws.Queue('overwatchAnalyticsEmitDLQ', {
  transform: {
    queue: { messageRetentionSeconds: 1209600, kmsMasterKeyId: 'alias/aws/sqs' }, // 14 days, KMS encrypted
  },
});

// Account Erasure Queue
// Admin data subject erasure: runs the account purge at once instead of waiting for the daily sweep.
const accountErasureQueueDLQ = new sst.aws.Queue('accountErasureQueueDLQ', {});
const accountErasureQueue = new sst.aws.Queue('accountErasureQueue', {
  visibilityTimeout: '16 minutes',
  dlq: {
    queue: accountErasureQueueDLQ.arn,
    retry: 2,
  },
});
const accountErasureQueueSubscription = accountErasureQueue.subscribe(
  {
    handler: 'apps/workers/src/queueHandlers/accountErasure.dispatch',
    runtime: 'nodejs24.x',
    timeout: '15 minutes',
    vpc: lambdaVpc,
    link: [
      ...allSecrets,
      eventBus,
      fabFileBucket,
      generatedImagesBucket,
      appFilesBucket,
      historyImportBucket,
      publishedArtifactsBucket,
      routerDistributionId,
      overwatchAnalyticsEmitDLQ,
    ],
    permissions: [
      {
        actions: ['s3:ListBucketVersions', 's3:DeleteObjectVersion'],
        resources: [
          fabFileBucket.arn,
          $interpolate`${fabFileBucket.arn}/*`,
          generatedImagesBucket.arn,
          $interpolate`${generatedImagesBucket.arn}/*`,
          appFilesBucket.arn,
          $interpolate`${appFilesBucket.arn}/*`,
          historyImportBucket.arn,
          $interpolate`${historyImportBucket.arn}/*`,
          publishedArtifactsBucket.arn,
          $interpolate`${publishedArtifactsBucket.arn}/*`,
        ],
      },
      {
        actions: ['cloudfront:CreateInvalidation'],
        resources: [router.nodes.cdn.apply(cdn => cdn.nodes.distribution.arn)],
      },
      ...callableFunctionDataForEraser.permissions,
    ],
    environment: {
      ...DEFAULT_LAMBDA_ENVIRONMENT,
      ...callableFunctionDataForEraser.environment,
    },
  },
  SINGLE_RECORD_BATCH
);

// Account and organization exports share a consumer and retry policy, with a payload discriminator.
// All write under the expiring exports/ prefix. Self-serve and organization exports email an
// authenticated app link; admin data subject exports are fetched from the admin user profile.
const accountDataExportQueueDLQ = new sst.aws.Queue('accountDataExportQueueDLQ', {});
const accountDataExportQueue = new sst.aws.Queue('accountDataExportQueue', {
  visibilityTimeout: '16 minutes',
  dlq: {
    queue: accountDataExportQueueDLQ.arn,
    retry: 2,
  },
});
const accountDataExportQueueSubscription = subscribeUnlessPreview(
  isPreviewStage,
  'accountDataExportQueue',
  accountDataExportQueue,
  {
    handler: 'apps/workers/src/queueHandlers/accountDataExport.dispatch',
    runtime: 'nodejs24.x',
    timeout: '15 minutes',
    memory: '2048 MB',
    // The zip is written to /tmp before upload; sized for MAX_FILE_BYTES in accountDataExport.ts.
    storage: '5 GB',
    vpc: lambdaVpc,
    link: [
      ...allSecrets,
      fabFileBucket,
      generatedImagesBucket,
      // Lists the per-user folders overlays declare (dataSubject/storagePrefixes.ts).
      appFilesBucket,
      eventBus,
      websocketApi,
      accountDataExportQueue,
    ],
    permissions: [
      {
        actions: ['s3:ListBucketVersions', 's3:DeleteObjectVersion'],
        resources: [fabFileBucket.arn, $interpolate`${fabFileBucket.arn}/*`],
      },
    ],
    environment: {
      ...DEFAULT_LAMBDA_ENVIRONMENT,
      APP_URL: $dev ? 'http://localhost:3000' : appUrlForLambdaEnv(),
    },
  },
  SINGLE_RECORD_BATCH
);

// Publish Thumbnail Queue
// Owner-only thumbnails of published bundles: one message per artifact version, enqueued by publish
// finalize, restore and AI revise (enqueuePublishThumbnail in packages/server-utils). Hosted only -
// the self-host worker image ships no browser (see selfhostParityPolicy.ts and
// manifestCoverage.repo.test.ts).
//
// Two functions. The queue handler (orchestrator) has the database and the private bucket: it
// loads the artifact, checks the version, builds the fully inlined document, stages it under
// drafts/ and invokes the renderer, then stores and records the WebP it gets back. The renderer
// runs the page in headless Chromium (@sparticuz/chromium) and has no application credentials or
// permissions: no link, no secrets, no VPC, no environment of its own, only the logging role. It reads
// the staged document through a short-lived presigned link and returns the image inline.
// infra/__tests__/publishThumbnailRenderer.test.ts holds both sides of that split.
// Each invocation also ends its own execution environment once its answer is delivered
// (apps/workers/src/media/lambdaRuntimeExit.ts), so every render starts in a fresh runtime and
// each REPORT line records that exit as Runtime.ExitError by design; the orchestrator still
// receives an ordinary result.
const publishThumbnailRenderer = new sst.aws.Function('PublishThumbnailRenderer', {
  handler: 'apps/workers/src/media/publishThumbnailRenderer.handler',
  runtime: 'nodejs24.x',
  // Runtime start (every invocation) + document fetch (15 s) + browser extraction and launch + the
  // 35 s render deadline + encode, close and the teardown check (up to 5 s).
  timeout: '75 seconds',
  // Chromium needs the headroom; @sparticuz/chromium documents ~1.6 GB as its floor.
  memory: '2048 MB',
  nodejs: {
    // @sparticuz/chromium resolves its brotli-packed binary relative to its own package dir, so it
    // cannot be bundled; playwright-core loads its protocol/driver files the same way. sharp is a
    // native addon (sst externalizes it by default but only ships it when installed). install
    // runs npm for the Lambda's linux platform, so the right prebuilds land in the zip.
    install: ['@sparticuz/chromium', 'playwright-core', 'sharp'],
    esbuild: {
      external: ['@sparticuz/chromium', 'playwright-core', 'sharp'],
    },
  },
  // @sparticuz/chromium ships only Open Sans, which has no arrows or symbols. Its fonts.conf already
  // scans /var/task/fonts, so these fallback faces need no code; /var/task also outlives the
  // per-render /tmp wipe (apps/workers/src/media/renderEnvironment.ts).
  copyFiles: [{ from: 'apps/workers/src/media/fonts', to: 'fonts' }],
});
const publishThumbnailQueueDLQ = new sst.aws.Queue('publishThumbnailQueueDLQ', {});
const publishThumbnailQueue = new sst.aws.Queue('publishThumbnailQueue', {
  visibilityTimeout: '4 minutes', // > the 150-second handler timeout + margin
  dlq: {
    queue: publishThumbnailQueueDLQ.arn,
    retry: 2,
  },
});
const publishThumbnailQueueSubscription = publishThumbnailQueue.subscribe(
  {
    handler: 'apps/workers/src/queueHandlers/publishThumbnail.dispatch',
    runtime: 'nodejs24.x',
    // Document build + the renderer invoke (aborted client-side at 90 s) + the upload and record.
    timeout: '150 seconds',
    memory: '1024 MB',
    vpc: lambdaVpc,
    link: [...allSecrets, publishedArtifactsBucket],
    permissions: [{ actions: ['lambda:InvokeFunction'], resources: [publishThumbnailRenderer.arn] }],
    environment: {
      ...DEFAULT_LAMBDA_ENVIRONMENT,
      // Origin the blessed /static/lib scripts load from inside the render (renderSandboxedBundle).
      APP_URL: $dev ? 'http://localhost:3000' : appUrlForLambdaEnv(),
      // Read by apps/workers/src/media/invokeThumbnailRenderer.ts.
      PUBLISH_THUMBNAIL_RENDERER_FUNCTION: publishThumbnailRenderer.name,
    },
  },
  {
    ...SINGLE_RECORD_BATCH,
    // Each render holds a 2 GB Chromium for up to a minute, and a backfill can enqueue the whole
    // library at once; cap the fan-out without reserving account concurrency. The renderer is
    // only ever invoked from here, so this caps it too.
    transform: { eventSourceMapping: { scalingConfig: { maximumConcurrency: 5 } } },
  }
);

// Data Lake Cleanup Queue
// Background phase-2 hard-delete sweep for a soft-deleted lake, offloaded off the request path.
// Links fabFileBucket because the sweep deletes each purged file's stored objects; no websocket.
const dataLakeCleanupQueueDLQ = new sst.aws.Queue('dataLakeCleanupQueueDLQ', {});
const dataLakeCleanupQueue = new sst.aws.Queue('dataLakeCleanupQueue', {
  visibilityTimeout: '12 minutes', // > the 10-minute handler timeout + margin
  dlq: {
    queue: dataLakeCleanupQueueDLQ.arn,
    retry: 3,
  },
});
const dataLakeCleanupQueueSubscription = dataLakeCleanupQueue.subscribe(
  {
    handler: 'apps/workers/src/queueHandlers/dataLakeCleanup.dispatch',
    runtime: 'nodejs24.x',
    timeout: '10 minutes',
    vpc: lambdaVpc,
    // githubLakeRevokeQueue: releasing a lake's GitHub connection hands a failed post-release uninstall
    // to it (releaseGitHubLakeConnection, githubLakeConnection.ts).
    link: [...allSecrets, fabFileBucket, githubLakeRevokeQueue],
    environment: {
      ...DEFAULT_LAMBDA_ENVIRONMENT,
    },
  },
  SINGLE_RECORD_BATCH
);

// Data Lake Taxonomy Analysis Queue (Queue + DLQ declared near the top of this file, since
// the chunk/vectorize subscriptions above need to link it too)
// Triggered once per batch (from finalizeBatchIfComplete) when the wizard opted into
// background AI tag suggestion. A single bounded OpenAI call over already-uploaded
// FabFiles - no buckets needed (metadata-only sampling in v1), but links websocketApi
// so the handler can push `data_lake_batch_progress` taxonomyStatus updates live.
const dataLakeTaxonomyQueueSubscription = subscribeUnlessPreview(
  isPreviewStage,
  'dataLakeTaxonomyQueue',
  dataLakeTaxonomyQueue,
  {
    handler: 'apps/workers/src/queueHandlers/dataLakeTaxonomyAnalysis.dispatch',
    runtime: 'nodejs24.x',
    timeout: '5 minutes',
    vpc: lambdaVpc,
    link: [...allSecrets, websocketApi, eventBus],
    environment: {
      ...DEFAULT_LAMBDA_ENVIRONMENT,
    },
  },
  SINGLE_RECORD_BATCH
);

// Lake Memory Extraction subscription (#1440 producer). Reads a lake's chunk text and calls the LLM
// per document (sequential, up to MAX_DOCS_PER_RUN=100), so it gets a 10-minute timeout - longer than
// taxonomy because it does per-document LLM work across the whole lake, not a single inference (the
// queue's visibilityTimeout is set to 12 min above to stay ahead of it). SINGLE_RECORD_BATCH so one
// lake fails in isolation and DLQs on its own.
const lakeMemoryQueueSubscription = subscribeUnlessPreview(
  isPreviewStage,
  'lakeMemoryQueue',
  lakeMemoryQueue,
  {
    handler: 'apps/workers/src/queueHandlers/lakeMemoryExtraction.dispatch',
    runtime: 'nodejs24.x',
    timeout: '10 minutes',
    vpc: lambdaVpc,
    // lakeMemoryQueue: this handler self-re-enqueues for bounded continuation (a lake too large for one
    // run sends the next slice's message to its own queue), so it needs Resource.lakeMemoryQueue.url and
    // the sqs:SendMessage grant that linking the queue confers.
    link: [...allSecrets, websocketApi, lakeMemoryQueue, eventBus],
    environment: {
      ...DEFAULT_LAMBDA_ENVIRONMENT,
    },
  },
  SINGLE_RECORD_BATCH
);

// Risk evidence subscription. partialResponses: the handler reports per-record failures so one bad
// message retries (and DLQs) alone. Links itself because it re-enqueues completion messages as debounced refresh requests.
const riskEvidenceQueueSubscription = riskEvidenceQueue.subscribe(
  {
    handler: 'apps/workers/src/queueHandlers/riskEvidence.dispatch',
    runtime: 'nodejs24.x',
    timeout: '2 minutes',
    vpc: lambdaVpc,
    link: [...allSecrets, riskEvidenceQueue],
    environment: {
      ...DEFAULT_LAMBDA_ENVIRONMENT,
    },
    permissions: [
      {
        actions: ['cloudwatch:PutMetricData'],
        resources: ['*'],
      },
    ],
  },
  { batch: { size: 10, partialResponses: true } }
);

// Model inconsistency detection subscription (#3057). 10 minutes, matching lake memory: the run makes
// up to ceil(MODEL_INCONSISTENCY_MEMBER_SAMPLE / MODEL_INCONSISTENCY_BATCH_SIZE) sequential LLM calls,
// each able to take the SmallLLMService timeout twice over, so its worst case is minutes rather than
// seconds (the queue's visibilityTimeout is 12 min above to stay ahead of it). The detector checks the
// remaining clock between batches and stops cleanly rather than being killed mid-call. No self-link:
// this handler does not re-enqueue - the pass is bounded to one sample per run by design.
// SINGLE_RECORD_BATCH so one lake fails in isolation and DLQs on its own.
const lakeInconsistencyModelQueueSubscription = subscribeUnlessPreview(
  isPreviewStage,
  'lakeInconsistencyModelQueue',
  lakeInconsistencyModelQueue,
  {
    handler: 'apps/workers/src/queueHandlers/lakeInconsistencyModelDetection.dispatch',
    runtime: 'nodejs24.x',
    timeout: '10 minutes',
    vpc: lambdaVpc,
    link: [...allSecrets, websocketApi],
    environment: {
      ...DEFAULT_LAMBDA_ENVIRONMENT,
    },
  },
  SINGLE_RECORD_BATCH
);

// Research run execution (#1682). 10 minutes, matching lake memory rather than taxonomy's 5: a run
// makes up to `maxResults` sequential LLM judgments and then one outbound page fetch per survivor,
// and the URL fetcher alone allows a long per-page budget. The loop stops itself short of the
// deadline (TIME_BUDGET_RESERVE_MS) so a run ends as `completed` with a `time_budget` stop reason
// rather than being killed mid-candidate and left `running` forever. fabFileBucket: a config that
// auto-admits trusted hits writes the admitted file through the ordinary ingestion door in-run.
const dataLakeResearchQueueSubscription = dataLakeResearchQueue.subscribe(
  {
    handler: 'apps/workers/src/queueHandlers/dataLakeResearchRun.dispatch',
    runtime: 'nodejs24.x',
    timeout: '10 minutes',
    vpc: lambdaVpc,
    link: [...allSecrets, fabFileBucket, eventBus],
    // The relevance judge defaults to Bedrock models, which sign with this role.
    permissions: [{ actions: ['bedrock:InvokeModel', 'bedrock:InvokeModelWithResponseStream'], resources: ['*'] }],
    environment: {
      ...DEFAULT_LAMBDA_ENVIRONMENT,
      // Research runs resolve the web-search provider like ChatCompletion does; same wiring
      // as infra/chatCompletion.ts and infra/agentExecutor.ts.
      ...(searxngUrl ? { SEARXNG_BASE_URL: searxngUrl } : {}),
    },
  },
  SINGLE_RECORD_BATCH
);

const driveLakeIngestQueueSubscription = subscribeUnlessPreview(
  isPreviewStage,
  'driveLakeIngestQueue',
  driveLakeIngestQueue,
  {
    handler: 'apps/workers/src/queueHandlers/driveLakeIngest.dispatch',
    runtime: 'nodejs24.x',
    timeout: '10 minutes',
    vpc: lambdaVpc,
    // fabFileBucket: the handler streams fetched Drive bytes into the FabFile bucket via
    // getFilesStorage().upload, which fires the existing objectCreated -> chunk -> vectorize pipeline.
    // driveLakeIngestQueue: this handler self-re-enqueues to defer a concurrent second sync behind the
    // one in flight, so it needs Resource.driveLakeIngestQueue.url and the sqs:SendMessage grant that
    // linking the queue confers (mirrors lakeMemoryQueue above).
    link: [...allSecrets, fabFileBucket, driveLakeIngestQueue],
    environment: {
      ...DEFAULT_LAMBDA_ENVIRONMENT,
    },
  },
  SINGLE_RECORD_BATCH
);

// Drive disconnect purge: deletes the files a disconnected Drive connection ingested, one bounded
// slice per run, then releases the connection. Links fabFileBucket for the stored-object deletes and
// its own queue because each slice re-enqueues the remainder.
const driveDisconnectPurgeQueueDLQ = new sst.aws.Queue('driveDisconnectPurgeQueueDLQ', {});
const driveDisconnectPurgeQueue = new sst.aws.Queue('driveDisconnectPurgeQueue', {
  visibilityTimeout: '12 minutes', // > the 10-minute handler timeout + margin
  dlq: {
    queue: driveDisconnectPurgeQueueDLQ.arn,
    retry: 3,
  },
});
const driveDisconnectPurgeQueueSubscription = subscribeUnlessPreview(
  isPreviewStage,
  'driveDisconnectPurgeQueue',
  driveDisconnectPurgeQueue,
  {
    handler: 'apps/workers/src/queueHandlers/driveDisconnectPurge.dispatch',
    runtime: 'nodejs24.x',
    timeout: '10 minutes',
    vpc: lambdaVpc,
    link: [...allSecrets, fabFileBucket, driveDisconnectPurgeQueue],
    environment: {
      ...DEFAULT_LAMBDA_ENVIRONMENT,
    },
  },
  SINGLE_RECORD_BATCH
);

const githubLakeIngestQueueSubscription = subscribeUnlessPreview(
  isPreviewStage,
  'githubLakeIngestQueue',
  githubLakeIngestQueue,
  {
    handler: 'apps/workers/src/queueHandlers/githubLakeIngest.dispatch',
    runtime: 'nodejs24.x',
    timeout: '10 minutes',
    vpc: lambdaVpc,
    // fabFileBucket for the uploads; the queue itself for deadline, rate-limit and claim-loser re-enqueues;
    // githubLakeRevokeQueue because retiring a lakeless connection can defer a failed uninstall there.
    link: [...allSecrets, fabFileBucket, githubLakeIngestQueue, githubLakeRevokeQueue],
    environment: {
      ...DEFAULT_LAMBDA_ENVIRONMENT,
    },
  },
  SINGLE_RECORD_BATCH
);

const githubLakeRevokeQueueSubscription = subscribeUnlessPreview(
  isPreviewStage,
  'githubLakeRevokeQueue',
  githubLakeRevokeQueue,
  {
    handler: 'apps/workers/src/queueHandlers/githubLakeRevoke.dispatch',
    runtime: 'nodejs24.x',
    timeout: '10 minutes',
    vpc: lambdaVpc,
    // Links its own queue: the handler re-enqueues for each remaining purge slice, and its release
    // hands a failed post-release uninstall back to this queue (githubLakeConnection.ts).
    link: [...allSecrets, fabFileBucket, githubLakeRevokeQueue],
    environment: {
      ...DEFAULT_LAMBDA_ENVIRONMENT,
    },
  },
  SINGLE_RECORD_BATCH
);

// Generated media a notebook or message delete could not purge within its request budget
// (packages/server-utils/src/sessions/purgeDeletedNotebookMedia.ts,
// apps/client/server/sessions/purgeDeletedMessageMedia.ts) finishes here.
const generatedMediaPurgeQueueDLQ = new sst.aws.Queue('generatedMediaPurgeQueueDLQ', {});
const generatedMediaPurgeQueue = new sst.aws.Queue('generatedMediaPurgeQueue', {
  visibilityTimeout: '6 minutes',
  dlq: {
    queue: generatedMediaPurgeQueueDLQ.arn,
    retry: 3,
  },
});
const generatedMediaPurgeQueueSubscription = subscribeUnlessPreview(
  isPreviewStage,
  'generatedMediaPurgeQueue',
  generatedMediaPurgeQueue,
  {
    handler: 'apps/workers/src/queueHandlers/generatedMediaPurge.dispatch',
    runtime: 'nodejs24.x',
    timeout: '5 minutes',
    vpc: lambdaVpc,
    // Links its own queue: a run that hits its deadline re-enqueues what it did not reach.
    link: [...allSecrets, generatedImagesBucket, generatedMediaPurgeQueue],
    environment: {
      ...DEFAULT_LAMBDA_ENVIRONMENT,
    },
  },
  {
    ...SINGLE_RECORD_BATCH,
    // 2 is the SQS minimum; each run deletes at most MAX_DELETES_PER_RUN keys (purgeDeletedNotebookMedia.ts).
    // Capped at the event source rather than on the function, so throttled polls never burn the DLQ retries.
    transform: { eventSourceMapping: { scalingConfig: { maximumConcurrency: 2 } } },
  }
);

// Render Job Queue
// The render engine step (packages/server-utils/src/generationJobs/wiring.ts resolveRenderJobQueueUrl) sends
// {jobId} here; the render worker (apps/workers/src/render/main.ts) long-polls it, as a Fargate service on hosted
// stages (infra/renderWorker.ts) or from the self-host chart, so there is no Lambda subscription. The visibility
// timeout covers the whole render cap (STUDIO_RENDER_MAX_WALL_CLOCK_MS, 30 minutes) plus the hand-back, so a
// running render is never redelivered to a second task.
const renderJobDLQ = new sst.aws.Queue('renderJobDLQ', {});
const renderJobQueue = new sst.aws.Queue('renderJobQueue', {
  visibilityTimeout: '35 minutes',
  dlq: {
    queue: renderJobDLQ.arn,
    retry: 3,
  },
});

// Generation Job Queue
// One engine step per message (submit, poll or store) for the generic GenerationJob engine; a step that
// needs another turn re-enqueues itself with a delay. The subscription timeout, queue visibility timeout
// and the engine lease (packages/server-utils/src/generationJobs/wiring.ts LEASE_MS) must stay ordered:
// timeout (5 min) < lease (5.5 min) < visibility (6 min), so a running step is never redelivered or
// overlapped by another worker. That ordering holds because Lambda enforces the timeout; the self-host
// runner (apps/workers/src/selfhost/main.ts) has no hard kill, so there it relies on provider and storage
// call timeouts and its own runBudgetMs is only advisory.
const generationJobDLQ = new sst.aws.Queue('generationJobDLQ', {});
const generationJobQueue = new sst.aws.Queue('generationJobQueue', {
  visibilityTimeout: '6 minutes',
  dlq: {
    queue: generationJobDLQ.arn,
    retry: 5,
  },
});
const generationJobQueueSubscription = generationJobQueue.subscribe(
  {
    handler: 'apps/workers/src/queueHandlers/generationJob.dispatch',
    runtime: 'nodejs24.x',
    timeout: '5 minutes',
    memory: '2048 MB',
    // Scene (compose) jobs download up to 200 MB of inputs and write the rendered MP4 under /tmp.
    storage: '2 GB',
    nodejs: {
      // ffmpeg-static resolves its binary relative to its own package dir, so it cannot be bundled; install runs
      // npm for the Lambda's linux platform, so its postinstall downloads the matching static ffmpeg into the zip.
      // Registered by apps/workers/src/queueHandlers/generationJob.ts, never imported by server-utils.
      install: ['ffmpeg-static'],
      esbuild: { external: ['ffmpeg-static'] },
    },
    vpc: lambdaVpc,
    link: [
      ...allSecrets,
      websocketApi,
      generatedImagesBucket,
      fabFileBucket,
      appFilesBucket,
      eventBus,
      generationCallbackQueue,
      generationJobQueue,
      // The render submit step hands the job to the render worker.
      renderJobQueue,
      // A masked image edit converts the mask to PNG there.
      imageProcessor,
    ],
    // Image jobs run our post-generation scan before the image is stored.
    permissions: [
      { actions: ['rekognition:DetectModerationLabels'], resources: ['*'] },
      mailBodyPutPermission(appFilesBucket),
    ],
    environment: {
      ...mailBodyEnvironment(appFilesBucket),
      ...DEFAULT_LAMBDA_ENVIRONMENT,
      ...TEST_GENERATION_PROVIDER_ENVIRONMENT,
    },
    concurrency: {
      // Store steps hold up to 256MB of output and providers rate-limit.
      reserved: 5,
    },
  },
  SINGLE_RECORD_BATCH
);

// Tavern Heartbeat Queue + DLQ
// These stay in core so that infra/web.ts Linkables and infra/dlqAlarms.ts can import
// them at module-level. The subscription (Lambda handler) moves to @bike4mind/premium-tavern
// contributeInfra() with an updated handler path pointing to the generated stub.
const tavernHeartbeatQueueDLQ = new sst.aws.Queue('tavernHeartbeatQueueDLQ', {});
const tavernHeartbeatQueue = new sst.aws.Queue('tavernHeartbeatQueue', {
  visibilityTimeout: '8 minutes',
  dlq: {
    queue: tavernHeartbeatQueueDLQ.arn,
    retry: 2,
  },
});

// Deep Agent Wake Queue
// One message → one wake cycle for one long-horizon agent (orient → act →
// reflect → groom). See apps/workers/src/deepAgent/wakeHandler.ts and
// docs/concepts/deep-agent-framework.md.
const deepAgentWakeQueueDLQ = new sst.aws.Queue('deepAgentWakeQueueDLQ', {});
const deepAgentWakeQueue = new sst.aws.Queue('deepAgentWakeQueue', {
  visibilityTimeout: '12 minutes',
  dlq: {
    queue: deepAgentWakeQueueDLQ.arn,
    retry: 2,
  },
});
const deepAgentWakeQueueSubscription = subscribeUnlessPreview(
  isPreviewStage,
  'deepAgentWakeQueue',
  deepAgentWakeQueue,
  {
    handler: 'apps/workers/src/deepAgent/wakeHandler.dispatch',
    runtime: 'nodejs24.x',
    timeout: '10 minutes',
    vpc: lambdaVpc,
    // eventBus: a recorded moderation incident queues its reviewer alert as an email.send event.
    link: [...allSecrets, eventBus],
    environment: {
      ...mailBodyEnvironment(appFilesBucket),
      ...DEFAULT_LAMBDA_ENVIRONMENT,
    },
    permissions: [
      mailBodyPutPermission(appFilesBucket),
      {
        actions: ['bedrock:InvokeModel'],
        resources: ['*'],
      },
      // deepAgent/toolMaterializer.ts wires imageGenerateStorage and runs image_generation/
      // edit_image tools (closes an agent-tool moderation bypass).
      {
        actions: ['rekognition:DetectModerationLabels'],
        resources: ['*'],
      },
      {
        // reactAct.ts publishes Lumina5/ReplSandbox SandboxUnavailable from its
        // fail-closed branch, alarmed at infra/alarms.ts:1064. This handler is
        // the only function that reaches it with Caller=wake - without the
        // grant the emit AccessDenies and the alarm watches a metric nobody
        // publishes. PutMetricData takes no resource scope.
        actions: ['cloudwatch:PutMetricData'],
        resources: ['*'],
      },
    ],
    copyFiles: [
      {
        from: 'apps/client/node_modules/tiktoken/tiktoken_bg.wasm',
        to: 'tiktoken_bg.wasm',
      },
    ],
    nodejs: {
      // The wake's act step runs LLM-authored code in an isolated-vm isolate
      // (b4m-core/agents/src/deepAgent/runtime/reactAct.ts). isolated-vm is a
      // native addon pulled in by a runtime `createRequire`, so esbuild would
      // inline a JS loader with no .node binary beside it. external + install
      // ships the real prebuild. Without this the wake still runs, but fails
      // closed: code_execute is dropped and an error is logged.
      install: ['isolated-vm'],
      esbuild: {
        external: ['isolated-vm'],
      },
    },
  },
  SINGLE_RECORD_BATCH
);

// SRE Fix Queue (defined before the SRE Job Queue because the Diagnostician dispatches to it)
// Dispatches repository_dispatch events to trigger GitHub Actions autofix workflow.
// Kept separate from the merged Job Queue — different retry policy/timeout and a
// downstream dispatch target (#8657).
const sreFixQueueDLQ = new sst.aws.Queue('sreFixQueueDLQ', {});
const sreFixQueue = new sst.aws.Queue('sreFixQueue', {
  visibilityTimeout: '5 minutes',
  dlq: {
    queue: sreFixQueueDLQ.arn,
    retry: 2,
  },
});
const sreFixQueueSubscription = subscribeUnlessPreview(
  isPreviewStage,
  'sreFixQueue',
  sreFixQueue,
  {
    handler: 'apps/workers/src/queueHandlers/sreFix.dispatch',
    runtime: 'nodejs24.x',
    timeout: '2 minutes',
    // 1024 MB, not 256: at 256 the handler died in INIT (module graph is the full
    // @bike4mind/database model set + GitHubService + Slack) and never logged a line.
    // Sized off sreJobQueue, which loads a comparable graph and peaks under 500 MB.
    memory: '1024 MB',
    vpc: lambdaVpc,
    link: [...allSecrets],
    environment: {
      ...DEFAULT_LAMBDA_ENVIRONMENT,
      APP_URL: $dev ? 'http://localhost:3000' : appUrlForLambdaEnv(),
    },
  },
  SINGLE_RECORD_BATCH
);

// SRE Job Queue (merged Analysis + Revision — #8657)
// Single queue for both analysis and revision jobs, discriminated by a `jobType`
// field on the message body. Analysis and revision share consumer profile (8-min
// timeout, 1024 MB, Bedrock + CloudWatch) and retry policy (retry 3), so they
// collapse into one queue + one handler. The Fix queue stays separate — it is a
// downstream dispatch target with a different retry policy and timeout.
//
// Replaced the former sreAnalysisQueue + sreRevisionQueue, which are removed in this
// same change. Deploy note: this rename is destroy-old + create-new, so any messages
// in flight on the old queues at cutover are dropped. Accepted because the SRE pipeline
// is low volume and self-healing (the rerun/retry endpoints re-enqueue) — deploy during
// a quiet window. For zero-loss, ship this queue first and drain the old ones before
// removing them. See PR #8657 "Additional Information".
const sreJobQueueDLQ = new sst.aws.Queue('sreJobQueueDLQ', {
  visibilityTimeout: '10 minutes',
  transform: {
    queue: {
      messageRetentionSeconds: 1209600, // 14 days for forensics
      kmsMasterKeyId: 'alias/aws/sqs', // Encrypt forensic payloads (error messages, stack traces)
    },
  },
});
const sreJobQueue = new sst.aws.Queue('sreJobQueue', {
  visibilityTimeout: '10 minutes', // Lambda timeout (8 min) + 2 min safety buffer
  dlq: {
    queue: sreJobQueueDLQ.arn,
    retry: 3,
  },
  transform: {
    queue: {
      kmsMasterKeyId: 'alias/aws/sqs', // Encrypt payloads (error messages, stack traces)
    },
  },
});
const sreJobQueueSubscription = subscribeUnlessPreview(
  isPreviewStage,
  'sreJobQueue',
  sreJobQueue,
  {
    handler: 'apps/workers/src/queueHandlers/sreJob.dispatch',
    runtime: 'nodejs24.x',
    timeout: '8 minutes',
    memory: '1024 MB',
    vpc: lambdaVpc,
    // eventBus: analysis emits sre.analysis.completed (routed to sreFixQueue by
    // infra/eventBus.ts). sreFixQueue stays linked for the revision path's direct dispatch.
    link: [...allSecrets, websocketApi, sreFixQueue, eventBus],
    environment: {
      ...DEFAULT_LAMBDA_ENVIRONMENT,
    },
    permissions: [
      {
        actions: ['bedrock:InvokeModel'],
        resources: ['*'],
      },
      {
        actions: ['cloudwatch:PutMetricData'],
        resources: ['*'],
      },
    ],
    copyFiles: [
      {
        from: 'apps/client/node_modules/tiktoken/tiktoken_bg.wasm',
        to: 'tiktoken_bg.wasm',
      },
    ],
    // reserved: 4 preserves the pre-merge aggregate capacity (analysis had 2 +
    // revision had 2). Note: this is now a single shared pool, NOT a per-stage
    // partition - a sustained analysis burst can consume all 4 slots and delay
    // revisions until visibility timeouts roll. Acceptable given low SRE volume;
    // raise this if revision latency suffers under co-tenancy.
    concurrency: ['production', 'dev'].includes($app.stage)
      ? {
          reserved: 4,
        }
      : undefined,
  },
  {
    // One message per invocation: each SRE job is an independent, long-running
    // (up to 8-min) LLM task, and the handler processes event.Records[0]. Making
    // size:1 explicit so multi-record batches can't silently drop records.
    batch: { size: 1 },
  }
);

// ---------------------------------------------------------------------------
// Overwatch Analytics Queue — receives product events for DAU/WAU/MAU tracking
// ---------------------------------------------------------------------------

const overwatchAnalyticsQueueDLQ = new sst.aws.Queue('overwatchAnalyticsQueueDLQ', {
  transform: {
    queue: { messageRetentionSeconds: 1209600, kmsMasterKeyId: 'alias/aws/sqs' }, // 14 days, KMS encrypted
  },
});

const overwatchAnalyticsQueue = new sst.aws.Queue('overwatchAnalyticsQueue', {
  visibilityTimeout: '3 minutes', // 6× Lambda timeout (30s) per AWS best practice
  dlq: {
    queue: overwatchAnalyticsQueueDLQ.arn,
    retry: 3,
  },
  transform: {
    // SSE-SQS, not SSE-KMS: the AWS-managed alias/aws/sqs key policy cannot be edited, so keep this as is.
    // The DLQ stays on KMS.
    queue: { sqsManagedSseEnabled: true },
  },
});

const overwatchAnalyticsQueueSubscription = subscribeUnlessPreview(
  isPreviewStage,
  'overwatchAnalyticsQueue',
  overwatchAnalyticsQueue,
  {
    handler: 'apps/client/server/premium-generated/queueHandlers/overwatchAnalytics.dispatch',
    runtime: 'nodejs24.x',
    timeout: '30 seconds',
    memory: '256 MB',
    vpc: lambdaVpc,
    link: [...allSecrets, websocketApi],
    environment: {
      ...DEFAULT_LAMBDA_ENVIRONMENT,
    },
    permissions: [{ actions: ['cloudwatch:PutMetricData'], resources: ['*'] }],
    // Only set reserved concurrency on production/dev to avoid exhausting account limits on PR stages.
    // `concurrency` belongs on the subscriber's function args (1st arg), not the
    // subscriber options (2nd arg, QueueSubscriberArgs), which has no such field.
    concurrency: ['production', 'dev'].includes($app.stage) ? { reserved: 10 } : undefined,
  },
  {
    batch: { size: 1 },
  }
);

// Agent Continuation Queue (self-dispatch)
//
// Enables Lambda self-dispatch for agent executions that exceed Lambda's 15-minute timeout.
// When the iteration loop detects the deadline approaching, it:
//   1. Checkpoints agent state (messages, token counters, steps) to MongoDB
//   2. Publishes a continuation message to this queue with `checkpointDepth` incremented
//   3. A new Lambda invocation CAS-claims the execution and resumes from the checkpoint
//
// Self-dispatch safety constraints (see agentExecutor.checkpointDepth.ts for constants):
//   - CHECKPOINT_DEPTH_WARNING = 25: emits `CheckpointDepthWarning` metric to catch runaway agents early
//   - MAX_CHECKPOINT_DEPTH    = 50: hard ceiling; Lambda refuses to process and marks the execution failed
//
// Message schema: { kind: 'continuation', executionId, connectionId, checkpointDepth }
// Handler:        apps/workers/src/queueHandlers/agentExecutor.ts -> processExecution()
const agentContinuationQueueDLQ = new sst.aws.Queue('agentContinuationQueueDLQ', {
  transform: {
    queue: {
      kmsMasterKeyId: 'alias/aws/sqs',
    },
  },
});
const agentContinuationQueue = new sst.aws.Queue('agentContinuationQueue', {
  visibilityTimeout: '16 minutes', // > 15min Lambda timeout
  dlq: {
    queue: agentContinuationQueueDLQ.arn,
    retry: 3,
  },
  transform: {
    queue: {
      kmsMasterKeyId: 'alias/aws/sqs',
    },
  },
});

// NOTE: The agentContinuationQueue subscription is set up in infra/agentExecutor.ts
// where the Agent Executor Lambda is defined, since it needs a reference to that Lambda.

// OptiHashi Run Completion Queue
// Handles async follow-up work, including credit settlement, when OptiHashi reports run completion/failure
const optihashiRunCompletionQueueDLQ = new sst.aws.Queue('optihashiRunCompletionQueueDLQ', {
  transform: {
    queue: {
      kmsMasterKeyId: 'alias/aws/sqs',
      messageRetentionSeconds: 1209600, // 14 days for forensics investigation
    },
  },
});
const optihashiRunCompletionQueue = new sst.aws.Queue('optihashiRunCompletionQueue', {
  visibilityTimeout: '24 minutes', // ≥ 6× handler timeout (4 min) per AWS recommendation
  dlq: {
    queue: optihashiRunCompletionQueueDLQ.arn,
    retry: 3,
  },
  transform: {
    queue: {
      kmsMasterKeyId: 'alias/aws/sqs',
    },
  },
});
const optihashiRunCompletionQueueSubscription = optihashiRunCompletionQueue.subscribe({
  handler: 'apps/client/server/premium-generated/optihashiRunCompletion.dispatch',
  runtime: 'nodejs24.x',
  timeout: '4 minutes',
  vpc: lambdaVpc,
  link: [...allSecrets, websocketApi],
  environment: {
    ...DEFAULT_LAMBDA_ENVIRONMENT,
  },
  permissions: [
    { actions: ['cloudwatch:PutMetricData'], resources: ['*'] },
    { actions: ['execute-api:ManageConnections'], resources: ['*'] },
    // Model calls follow the user's model choice, which can be a Bedrock provider outside the anthropic/amazon ARNs used elsewhere.
    { actions: ['bedrock:InvokeModel', 'bedrock:InvokeModelWithResponseStream'], resources: ['*'] },
  ],
});

// Bob Panel Run Queue (@bike4mind/premium-bob, issue #33 step B)
// POST /api/premium-bob/bob-run creates the bob_runs doc + enqueues here, then returns
// 202 {runId}; this worker runs the ~60s five-persona panel and finalizes the doc. The
// handler lives in the overlay and is re-exported into the stable premium-generated path
// via b4mContributions.serverHandlerStubs (same pattern as optihashiRunCompletion above).
// Bob is a paid premium AI feature whose messages carry user prompts and panel outputs, so it
// matches the optihashi/agent-continuation sensitivity tier: KMS-at-rest on both queues, and an
// extended DLQ retention so a stuck panel run is still debuggable beyond SQS's 4-day default
// (e.g. a weekend + on-call handoff).
const bobRunQueueDLQ = new sst.aws.Queue('bobRunQueueDLQ', {
  transform: {
    queue: {
      kmsMasterKeyId: 'alias/aws/sqs',
      messageRetentionSeconds: 1209600, // 14 days for forensics investigation
    },
  },
});
const bobRunQueue = new sst.aws.Queue('bobRunQueue', {
  // ≥ the worker timeout below (+ buffer) so an in-flight run isn't redelivered mid-panel.
  visibilityTimeout: '6 minutes',
  dlq: {
    queue: bobRunQueueDLQ.arn,
    retry: 2,
  },
  transform: {
    queue: {
      kmsMasterKeyId: 'alias/aws/sqs',
    },
  },
});
const bobRunQueueSubscription = bobRunQueue.subscribe(
  {
    handler: 'apps/client/server/premium-generated/bobRunWorker.dispatch',
    runtime: 'nodejs24.x',
    // The panel (5 parallel persona reads + merge + publish) targets ≤ ~5 min end to end.
    timeout: '5 minutes',
    memory: '1024 MB',
    vpc: lambdaVpc,
    // appFilesBucket: a run's first-screen screenshots are stored under bob-screenshots/<runId>/.
    // eventBus: the org credit alert email from a run's debit is queued as an email.send event.
    link: [...allSecrets, websocketApi, appFilesBucket, eventBus],
    environment: {
      ...DEFAULT_LAMBDA_ENVIRONMENT,
    },
    // Progress/finalize is written to the bob_runs doc; ManageConnections lets the worker
    // push live status over the reading-screen websocket subscription (issue #33 step D).
    // PutMetricData (no resource scope) is for Lumina5/AnthropicAPI emitted from llm-adapters.
    permissions: [
      { actions: ['execute-api:ManageConnections'], resources: ['*'] },
      { actions: ['cloudwatch:PutMetricData'], resources: ['*'] },
    ],
    nodejs: {
      // playwright-core cannot be bundled, so external + install ships it. Pinned in apps/client to
      // the remote Chromium's Playwright: a connect needs the same version on both ends.
      install: ['playwright-core'],
      esbuild: {
        external: ['playwright-core'],
      },
    },
  },
  SINGLE_RECORD_BATCH
);

// LibreOncology mock-oral audio render (@bike4mind/premium-libreoncology). Declared here rather than in
// the overlay's contributeInfra so web can link it; the worker is re-exported via serverHandlerStubs.
const libreoncologyAudioRenderQueueDLQ = new sst.aws.Queue('libreoncologyAudioRenderQueueDLQ', {});
const libreoncologyAudioRenderQueue = new sst.aws.Queue('libreoncologyAudioRenderQueue', {
  // Must exceed the worker timeout plus the 30s the worker's render claim outlives it, or a
  // still-running render is redelivered.
  visibilityTimeout: '16 minutes',
  dlq: {
    queue: libreoncologyAudioRenderQueueDLQ.arn,
    retry: 2,
  },
});
const libreoncologyAudioRenderQueueSubscription = libreoncologyAudioRenderQueue.subscribe(
  {
    handler: 'apps/client/server/premium-generated/libreoncologyAudioRender.dispatch',
    runtime: 'nodejs24.x',
    timeout: '15 minutes',
    memory: '1024 MB',
    vpc: lambdaVpc,
    link: [...allSecrets, fabFileBucket],
    environment: {
      ...DEFAULT_LAMBDA_ENVIRONMENT,
    },
  },
  {
    ...SINGLE_RECORD_BATCH,
    // Every job draws on the org's one ElevenLabs key, shared with live voice sessions, so unbounded
    // fan-out would rate-limit the live product. 2 is the lowest value AWS accepts.
    transform: { eventSourceMapping: { scalingConfig: { maximumConcurrency: 2 } } },
  }
);

// Package-declared queue pairs. Core alarms the DLQ (dlqAlarms.ts) and links both URLs
// (web.ts) but subscribes no consumer: sst.config.ts hands the pairs to a package's
// contributeInfra, which subscribes its own. Without core names nothing stops a pair from
// reusing a core logical name, so codegen without infra/ fails the deploy here.
const reservedContributedQueueNames = reservedQueueNames(generatedInfraResources);
const { contributedInfraResources } = generatedInfraResources;
if (reservedContributedQueueNames === null && contributedInfraResources.queues.length > 0) {
  throw new Error(
    '[infra] core resource names unknown (codegen ran without infra/); refusing to create contributed queues. ' +
      'Re-run pnpm codegen with infra/ present.'
  );
}
const contributedQueuePartition = partitionContributedQueues(
  contributedInfraResources.queues,
  reservedContributedQueueNames ?? { resourceNames: [], envNames: [], dlqLabels: [] }
);
for (const line of describeDroppedContributions('contributed queue', contributedQueuePartition)) {
  console.warn(`[infra] ${line}`);
}

export const contributedQueues: Record<
  string,
  { spec: ContributedQueueSpec; queue: sst.aws.Queue; dlq: sst.aws.Queue }
> = Object.fromEntries(
  contributedQueuePartition.registered.map(spec => {
    const pair = buildQueuePair<$util.Output<string>>(contributedQueuePairOptions(spec));
    // partitionContributedQueues only registers durations QueueArgs accepts, within the SQS 12-hour ceiling.
    const dlq = new sst.aws.Queue(pair.dlqName, pair.dlqArgs as sst.aws.QueueArgs);
    const queue = new sst.aws.Queue(pair.name, pair.queueArgs(dlq.arn) as sst.aws.QueueArgs);
    return [spec.name, { spec, queue, dlq }];
  })
);

export {
  // Queues
  fabFileChunkQueue,
  fabFileVectorizeQueue,
  generationCallbackQueue,
  imageGenerationQueue,
  imageEditQueue,
  generationJobQueue,
  renderJobQueue,
  researchEngineQueue,
  whatsNewGenerationQueue,
  notebookCurationQueue,
  agentProactiveMessageQueue,
  slackExportQueue,
  githubWebhookQueue,
  webhookDeliveryQueue,
  callableFunctionCallQueue,
  questExportQueue,
  accountDataExportQueue,
  accountErasureQueue,
  publishThumbnailQueue,
  dataLakeCleanupQueue,
  dataLakeTaxonomyQueue,
  dataLakeResearchQueue,
  lakeMemoryQueue,
  riskEvidenceQueue,
  lakeInconsistencyModelQueue,
  driveLakeIngestQueue,
  driveDisconnectPurgeQueue,
  githubLakeIngestQueue,
  githubLakeRevokeQueue,
  generatedMediaPurgeQueue,
  tavernHeartbeatQueue,
  deepAgentWakeQueue,
  sreFixQueue,
  sreJobQueue,
  agentContinuationQueue,
  optihashiRunCompletionQueue,
  bobRunQueue,
  libreoncologyAudioRenderQueue,
  // DLQs
  fabFileChunkQueueDLQ,
  fabFileVectorizeQueueDLQ,
  fabFileModerationDLQ,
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
  publishThumbnailQueueDLQ,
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
  generatedMediaPurgeQueueDLQ,
  tavernHeartbeatQueueDLQ,
  deepAgentWakeQueueDLQ,
  sreFixQueueDLQ,
  sreJobQueueDLQ,
  overwatchAnalyticsQueue,
  overwatchAnalyticsQueueDLQ,
  overwatchAnalyticsEmitDLQ,
  agentContinuationQueueDLQ,
  optihashiRunCompletionQueueDLQ,
  bobRunQueueDLQ,
  libreoncologyAudioRenderQueueDLQ,
  // Subscriptions
  fabFileChunkQueueSubscription,
  fabFileVectorizeQueueSubscription,
  generationCallbackQueueSubscription,
  imageGenerationQueueSubscription,
  imageEditQueueSubscription,
  generationJobQueueSubscription,
  fabFileBucketNotification,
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
  publishThumbnailRenderer,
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
  generatedMediaPurgeQueueSubscription,
  deepAgentWakeQueueSubscription,
  sreFixQueueSubscription,
  sreJobQueueSubscription,
  overwatchAnalyticsQueueSubscription,
  optihashiRunCompletionQueueSubscription,
  bobRunQueueSubscription,
  libreoncologyAudioRenderQueueSubscription,
};
