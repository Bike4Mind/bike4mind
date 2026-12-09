import type { ParityPolicyEntry } from './selfhostParityInventory';

// `issue` is the capability's shared roadmap epic (schedules, or every other kind), not a per-gap issue.
function reviewed(
  id: string,
  fingerprint: string,
  disposition: ParityPolicyEntry['disposition'],
  hostedAwsSignals: string[],
  portable?: ParityPolicyEntry['portable']
): ParityPolicyEntry {
  const schedule = id.startsWith('schedule:');
  return {
    id,
    fingerprint,
    disposition,
    issue: `Bike4Mind/bike4mind#${schedule ? 2694 : 2693}`,
    reason:
      disposition === 'portable'
        ? 'Reviewed registration/route only. Configured resources/providers and actual outcome proof remain required.'
        : disposition === 'excluded'
          ? 'Dead-letter infrastructure, not a separate workflow. Associated consumer configuration and recovery remain tracked.'
          : schedule
            ? 'Hosted cadence retained, including disabled/conditional slots. Local mapping/capability and outcome acceptance remain tracked.'
            : 'Hosted target retained. Local consumer/routing, provider capability or outcome acceptance remains tracked.',
    hostedAwsSignals,
    ...(portable ? { portable } : {}),
  };
}

const gap = (id: string, fingerprint: string, signals: string[] = []): ParityPolicyEntry =>
  reviewed(id, fingerprint, 'pending', signals);
// A gap whose reason is specific to the entry: who reaches it on self-host and what wiring it needs.
// The registered-but-unconsumed ones must stay in sync with REGISTERED_WITHOUT_CONSUMER in
// b4m-core/resource/src/manifestCoverage.repo.test.ts.
const gapBecause = (id: string, fingerprint: string, reason: string, signals: string[] = []): ParityPolicyEntry => ({
  ...reviewed(id, fingerprint, 'pending', signals),
  reason,
});
const broker = (id: string, fingerprint: string, signals: string[] = []): ParityPolicyEntry =>
  reviewed(id, fingerprint, 'excluded', signals);
// Excluded because the capability only exists on the hosted deployment, so the reason is per entry.
const hostedOnly = (id: string, fingerprint: string, reason: string, signals: string[] = []): ParityPolicyEntry => ({
  ...reviewed(id, fingerprint, 'excluded', signals),
  reason,
});
const wired = (
  id: string,
  fingerprint: string,
  portable: NonNullable<ParityPolicyEntry['portable']>,
  signals: string[] = []
): ParityPolicyEntry => reviewed(id, fingerprint, 'portable', signals, portable);

// Reviewed snapshots, never automatically refreshed by CI. Portable means wiring only.
export const selfhostParityPolicy: readonly ParityPolicyEntry[] = [
  broker(
    'queue:infra/dlqTriageSweepDeadLetter.ts:dlqTriageSweepDlq',
    '9b50d2ee5aab9b8863d87f7e34cdf2de4ca5ac20add49108688550c161f883ef'
  ),
  hostedOnly(
    'schedule:infra/cron.ts:dlqTriageSweep',
    '76e06b34121662f2c8a72c2504786c60c2e52a6bf9615d74dcefdcb486d9611a',
    'Hosted CloudWatch alarm and SQS dead-letter sampling; portable deployments do not run the hosted alarm sweep.',
    ['cloudwatch:DescribeAlarms', 'import:@aws-sdk/client-cloudwatch', 'lambda:ListEventSourceMappings']
  ),
  broker(
    'queue:infra/organizationRetention.ts:organizationRetentionDlq',
    '61a4b9030f411cd508ec74744b0074d7a3eb8c768849717076cc54adef56dc88'
  ),
  wired(
    'schedule:infra/organizationRetention.ts:organizationRetention',
    '7ea11b9de6d3ae43e0de28d83b04a8d0d9cafe73995002991764542533aeaead',
    {
      source: 'apps/workers/src/selfhost/organizationRetention.ts',
      symbol: 'registerOrganizationRetention',
      fingerprint: '0690084e4c9c0d8804272a8837ccf4775a4551c65f0388c2850cf02569b82a3b',
    }
  ),
  broker(
    'queue:infra/dataRetentionEnforcement.ts:dataRetentionEnforcementDlq',
    'c7620000ae0dad42c9d853aa7f1cedb4f481a34159d152daf09ba9d0e77fdb1c'
  ),
  gapBecause(
    'schedule:infra/dataRetentionEnforcement.ts:dataRetentionEnforcement',
    '0403536db9935a752b5bda678197ebaf98cc3078f5d69f1f96a67f6a65550c39',
    'Data-subject retention enforcement is not scheduled on self-host yet; its run metrics use hosted CloudWatch.',
    ['cloudwatch:PutMetricData']
  ),
  broker(
    'queue:infra/adminMorningBrief.ts:adminMorningBriefDlq',
    '924cc3b4b957815197b48d2b07e01f4f3e0232a7abb28c84013680c7c0790a3e'
  ),
  gapBecause(
    'schedule:infra/adminMorningBrief.ts:adminMorningBrief',
    '8b48c351ae4b9195598cc785ae0024881b8e0f10a1b4d4826d320840bdea8f0e',
    'Opt-in admin brief uses hosted CloudWatch alarms and the LiveOps destination; self-host scheduling and alternate alarm capability are not wired.',
    ['cloudwatch:DescribeAlarms']
  ),
  hostedOnly(
    'eventRule:infra/accountCreationAlarms.ts:AccountCreationMetricsSchedule',
    '9d2ddf0c3ceef7f68d02ed9c94f45f49696138113f004bb2afe4755abba28db4',
    'Hosted CloudWatch account census on monitored stages; no local notification destination is configured.',
    ['cloudwatch:PutMetricData', 'cloudwatch:namespace', 'import:@aws-sdk/client-cloudwatch']
  ),
  broker(
    'queue:infra/accountDeletionSweepDeadLetter.ts:accountDeletionSweepDlq',
    '4f179a524f88f9fa1591e10ef49e059739874e34149e31d47040df2990aefe82'
  ),
  broker(
    'queue:infra/accountCreationAlarms.ts:AccountCreationMetricsDlq',
    'b7da52e4fed0858908b1856568bbe08fb05174dc9897d3b55e4ddd2e5ee877ff'
  ),
  hostedOnly(
    'eventRule:infra/analyticsRollup.ts:AnalyticsRollupSchedule',
    'f5c19e342364f11a3086ba7e58d5a98952fcd15c01d4cff5bb5a19da5c18c6c8',
    'Hosted nightly product-analytics rollup; the self-host worker runner does not schedule it yet.'
  ),
  broker(
    'queue:infra/analyticsRollup.ts:AnalyticsRollupDlq',
    '7f73b5894ddbc0513e0c50e1c08120e2c5cf134acb6b1b4368d881e9b4bca2e5'
  ),
  broker(
    'queue:infra/businessMetricAlerts.ts:businessMetricAlertsDLQ',
    'c03bea4582b31c2891db64231050d35dd01b0ed92b5717ead2a687ee1516816b'
  ),
  hostedOnly(
    'schedule:infra/businessMetricAlerts.ts:businessMetricAlerts',
    '59cb1676d5a738e2b592fe9eca1ab669f88d9b4a4406ab34c42b80928cbccd19',
    'Hosted business analytics and Stripe receipts; not applicable to a portable deployment.'
  ),
  broker(
    'queue:infra/sideAppHealthAlerts.ts:sideAppHealthAlertsDLQ',
    'c57befb67d95d7e1f3bbd73cb4d5d2a5dbe47229a207faff054b2527455343a8'
  ),
  hostedOnly(
    'schedule:infra/sideAppHealthAlerts.ts:sideAppHealthAlerts',
    '9c9d15db0d1a77cad149404e4e8b4f14f9566f24930ee9ad8a525017025a1b97',
    'Hosted operator alerting on connected-app traffic; not applicable to a portable deployment.'
  ),
  hostedOnly(
    'queue:infra/statusExternalWatch.ts:statusExternalWatchDLQ',
    '6bb7d7cd3d4dbe25390aaa6060231ba9d720a55b7e13b605f99acf886efd41b2',
    'DLQ of the hosted off-app status check, which exists only with a hosted status site.'
  ),
  hostedOnly(
    'schedule:infra/statusExternalWatch.ts:statusExternalWatch',
    '86411db76f5b96e4b3b3c773026b345254d1b28dc58738d0a5d8058c80fdea15',
    'Checks the hosted app from another AWS region for the hosted status site; a portable deployment has no status site.'
  ),
  broker('queue:infra/statusPage.ts:statusTickDLQ', 'c74a0dcd0be7dfe4a366a2e86e577b0b9befb3f32abbb673372252414f5fd379'),
  wired(
    'schedule:infra/statusPage.ts:statusTick',
    '3f769d8a48122dd2b6e7d0b9f8bc7ca028012190b0d0726880d489358dd44e57',
    {
      source: 'apps/workers/src/selfhost/statusTick.ts',
      symbol: 'registerStatusTick',
      fingerprint: '96da568c0d03549f99d36bc619511f090e205e61af2e8fd7f4d4f6aeb4225665',
    },
    [
      'bedrock:*',
      'bedrock:ListFoundationModels',
      'cloudwatch:DescribeAlarms',
      'cloudwatch:PutMetricData',
      'cloudwatch:namespace',
      'events:PutEvents',
      'execute-api:ManageConnections',
    ]
  ),
  broker(
    'queue:infra/integrationHealthCheckDeadLetter.ts:integrationHealthCheckDlq',
    '7c784c75a8cb2fb98a89a5e007fcab2d8531ef312c1da8dcb61d2422a5105cef'
  ),
  wired(
    'event:infra/eventBus.ts:brief-compose',
    '0f16644c119df424cd402aacc1d5d2555431124b9a76de5b27333ae4486498b5',
    {
      source: 'apps/workers/src/selfhost/eventDispatch.ts',
      symbol: 'event:brief.compose',
      fingerprint: 'ea0c848c3a5ab33205828c86daa343c861e9870d848d27ebe37ea571ffcf5a5b',
    },
    ['bedrock:*']
  ),
  wired(
    'event:infra/eventBus.ts:delegation-process',
    '991a20385f2f5cec6d9964eb37680b8d5da15440c3514c6475d6537ebc77364e',
    {
      source: 'apps/workers/src/selfhost/eventDispatch.ts',
      symbol: 'event:delegation.process',
      fingerprint: 'fe26655906a5ee7f0c34fb0217931ab014a959978e199404af1db6366df8a1d0',
    },
    ['bedrock:*']
  ),
  gap('event:infra/eventBus.ts:email-send', 'eff6a03a091efa68ad9d1ba70e8635b7604c2f33ebb57f307db27b70d8940314'),
  gap(
    'event:infra/eventBus.ts:moderation-escalation-alert',
    'f4299c61eaf67b9ece980f6321d71fa95378cba3efb8def5e95c279e4b5bb9a7',
    ['ssm:GetParameter']
  ),
  gap(
    'event:infra/eventBus.ts:notebook-curation-complete-analytics',
    'edb3c20d2fa6c4458775d9ce778381de6df19f4b599315630b954d34757f97d1'
  ),
  wired(
    'event:infra/eventBus.ts:notebook-curation-start',
    '620f735868e93844621860f9eaec1d76ffa9c9fd1b0f35d5bdba18110a26adb7',
    {
      source: 'apps/workers/src/selfhost/eventDispatch.ts',
      symbol: 'event:notebook.curation.start',
      fingerprint: '13f4af25b4f9fd230d32db0d114ccc974fbc69fa23f49da6f53f1512ca9fd912',
    },
    ['bedrock:*']
  ),
  wired(
    'event:infra/eventBus.ts:notification-push',
    '9519e9e215d2cb081c5045d865c7f1e1cec1176b2c167edbb5d72b13aee4743f',
    {
      source: 'apps/workers/src/selfhost/eventDispatch.ts',
      symbol: 'event:notification.push',
      fingerprint: '69bb11478b79cf26dc283f1d7d33e39453a4d9a9c4bb5ad4a7c09bcae4ce5249',
    }
  ),
  wired(
    'event:infra/eventBus.ts:RiskEvidenceCompletion',
    '4c061c91603a4206bb0f27ee214d9da78c94c628f5826975077f50a2ea6b77f6',
    {
      source: 'apps/workers/src/selfhost/eventDispatch.ts',
      symbol: 'event:completion.completed',
      fingerprint: 'c0ac369d7d2401651a598cc4ac6ea604ffd220693026038d38799be04a9f52f8',
    }
  ),
  wired(
    'event:infra/eventBus.ts:session-auto-name',
    '13f4575da5f844ed716606723e68feffa8b43dacff844d3b0585954df6a0bc62',
    {
      source: 'apps/workers/src/selfhost/eventDispatch.ts',
      symbol: 'event:session.auto_name',
      fingerprint: 'e8d113fe481e3278c8fbcc2a19766a80b213e7e2d0320754b5e8537a00c9300a',
    },
    ['bedrock:*']
  ),
  wired(
    'event:infra/eventBus.ts:session-context-summarize',
    '21c3122839f1ec7fae9bfd35d32f9bf533ce187c6695f5aaba441a51d07e360e',
    {
      source: 'apps/workers/src/selfhost/eventDispatch.ts',
      symbol: 'event:session.context_summarize',
      fingerprint: '90cbf2926796ba816d8a629551133c65c120299a06adf380e7fc60648ac30af6',
    },
    ['bedrock:*']
  ),
  wired(
    'event:infra/eventBus.ts:session-summarize',
    '6c58dbef5f5b0c3c5fd3abc21a926091d9f538bb1e0ab18f479e8ee0b9e20da6',
    {
      source: 'apps/workers/src/selfhost/eventDispatch.ts',
      symbol: 'event:session.summarize',
      fingerprint: '10e91ee72728446510951ddff24d5d837edb97c35839502fc53a0a6aa466b6f6',
    },
    ['bedrock:*']
  ),
  wired(
    'event:infra/eventBus.ts:session-tag',
    'de364abf492c03e7c7cdc146858e4c967e9e38748bff6d03c169a806a246e438',
    {
      source: 'apps/workers/src/selfhost/eventDispatch.ts',
      symbol: 'event:session.tag',
      fingerprint: '703f157442db801169e5f9b492680818fcff5ef1e9f7eab5526a362f170760a1',
    },
    ['bedrock:*']
  ),
  gap('event:infra/eventBus.ts:spider-start', '4e7fd24c48425f1e501280414b3fc4d2f595733652d7f0e356e1cb0ab3d61d18', [
    'bedrock:*',
  ]),
  gap('event:infra/eventBus.ts:SreFixDispatch', 'fa1122e45e2de82ee4a61c73ce860a679f2f5ce735bc628dd56a35c82977a648'),
  wired(
    'event:infra/eventBus.ts:stripe-customer-subscription-updated',
    '5ec97961a5cf18f3f33e81c99fa7864a1935a0a553a6f7a848816cefb654d0bd',
    {
      source: 'apps/workers/src/selfhost/eventDispatch.ts',
      symbol: 'event:stripe.cus.sub.updated',
      fingerprint: 'd90193ad176754a1c4dd233b8226ed83f31271f96d0560ce005893fc5c46505a',
    },
    ['cloudwatch:PutMetricData']
  ),
  wired(
    'event:infra/eventBus.ts:stripe-invoice-payment-succeeded',
    '8fefaf99cf7d47b70bc4a83a91f6e28f44da11da25dba79b1eea688c5b3088e3',
    {
      source: 'apps/workers/src/selfhost/eventDispatch.ts',
      symbol: 'event:stripe.invoice.payment_succeeded',
      fingerprint: '9900e1b970c970efcd8bae97566d735b7a9195c51e46ca958069863945ff8902',
    },
    ['cloudwatch:PutMetricData']
  ),
  wired(
    'event:infra/eventBus.ts:studio-job-completed',
    'e7beedb18fcf2c36291fb67fe8d8ec21c1a82a090c5f38da6e72ffdce458ce93',
    {
      source: 'apps/workers/src/selfhost/eventDispatch.ts',
      symbol: 'event:studio.job.completed',
      fingerprint: '2bfca4af51020b41347de4b897420245d732369f68cdabb23818b4620ab363d6',
    }
  ),
  gap('event:infra/eventBus.ts:telemetry-alert', 'def925f78cc4e8633002a7696fe56a7e2e075a2e420f0bb8099ee9d2e8b327c0', [
    'bedrock:*',
  ]),
  gap(
    'schedule:infra/imageModerationReviewSweep.ts:imageModerationReviewSweep',
    '4692bf5c8bc68e0c4ccaa782775fc5694d8f403f22fbaa9afa8cd03bd9ba0a73',
    ['cloudwatch:PutMetricData', 'import:@aws-sdk/client-cloudwatch']
  ),
  broker(
    'queue:infra/imageModerationReviewSweepDeadLetter.ts:imageModerationReviewSweepDlq',
    '06f3d5cc8a9b4afccafb7b3c0fb8eff209320893497ce9c5589c4c0681fad6e1'
  ),
  wired(
    'event:infra/llm.ts:create-memento',
    '5b17c92749a15d48ede31049684581cea9f72aaa98f0c3e0892a67b281c0e84a',
    {
      source: 'apps/workers/src/selfhost/eventDispatch.ts',
      symbol: 'event:completion.completed',
      fingerprint: 'c0ac369d7d2401651a598cc4ac6ea604ffd220693026038d38799be04a9f52f8',
    },
    ['bedrock:*']
  ),
  gap('event:infra/llm.ts:slack-completion-start', '7cfedef3ce297637f3f09f3a7a26f9a50b8494dab8c1d6444f41ca43aad263df', [
    'bedrock:*',
    'cloudwatch:PutMetricData',
    'events:PutEvents',
  ]),
  gapBecause(
    'event:infra/llm.ts:slack-quick-ask',
    '20e58bb73110c033f97509a353aaf0430ef5740745d1dd562ccc0052942823b7',
    'Slack DM completions are not wired on self-host; see slack-completion-start.'
  ),
  gap(
    'eventRule:infra/serviceHealthAlarms.ts:EcsTaskFailedToStartRule',
    '2b68b75cf6843e937ae8e8686a3eb7d2a5b68a5f3ff785b117d5cab8364b0a2f'
  ),
  hostedOnly(
    'eventRule:infra/providerSpend.ts:ProviderAdminKeyChangeRule',
    '4ad2a9c06c430743b7ea5dfd109510fd24fa948cfce64597f74096b5127e62cd',
    'Records access to the provider admin key store, which exists only on hosted stages that run scheduled jobs; self-host reads the keys from its own configuration.',
    ['cloudwatch:PutMetricData']
  ),
  hostedOnly(
    'eventRule:infra/providerSpend.ts:ProviderAdminKeyKmsChangeRule',
    'ea7836c85a2e65eaef391a4ff35cde8708bcc7ba1edff3f35077801fba7f36ca',
    'Records access to the provider admin key store, which exists only on hosted stages that run scheduled jobs; self-host reads the keys from its own configuration.',
    ['cloudwatch:PutMetricData']
  ),
  hostedOnly(
    'eventRule:infra/providerSpend.ts:ProviderAdminKeyReadRule',
    'a8d4ca3aacaa82b9fc18b4b0b1c246a6d09000acc10144e1a7031c5880fd9043',
    'Records access to the provider admin key store, which exists only on hosted stages that run scheduled jobs; self-host reads the keys from its own configuration.',
    ['cloudwatch:PutMetricData']
  ),
  hostedOnly(
    'eventRule:infra/secretsAtRestKeyAccess.ts:createMonitoring()',
    '3bd6eca39f72a0dccd39945c826fe89c883382f1e6189725397e66b75a60d853',
    'Records refused Decrypts and changes of the hosted KMS key that wraps the stage data key; self-host has no KMS key.'
  ),
  hostedOnly(
    'function:infra/secretsAtRestKeyAccess.ts:SecretsAtRestUnwrapProbe',
    'dcaf3449efdf5f42c022e2691e87bdd4448411cb7ced16daa0ae6615a506145a',
    'Manual check that a VPC function reaches KMS; self-host has no KMS key or VPC.'
  ),
  gap(
    'function:infra/agentExecutor.ts:AgentExecutor',
    '9a6f48eb43c47263684d4226bb1f3a7999d6315ed6995ab3dc983079f16a3b5d',
    [
      'bedrock:InvokeModel',
      'bedrock:InvokeModelWithResponseStream',
      'cloudwatch:PutMetricData',
      'events:PutEvents',
      'lambda:InvokeFunction',
    ]
  ),
  hostedOnly(
    'function:infra/callableFunctionSourceFetch.ts:callableFunctionSourceFetch',
    '1509db58716ac7ef24d43c1a3f1bee9334f5ea9f18403fc1815ce458a8a2d0b5',
    'Isolates hosted callable function source fetches outside the VPC with no secrets; self-host runs the same pinned fetch in-process when no fetch function is named.'
  ),
  gap('function:infra/database.ts:DatabaseCleaner', '4a9e9671adff8ab970cdf7bfb2d405f5308aa47dbe1bcf4c98c7072d57b1b78a'),
  gap(
    'function:infra/database.ts:DatabaseMigrator',
    '462c6f058dbb71387b5743c26322a4f3bcafec7040bf8eb2b68e1c437c30837c'
  ),
  gap('function:infra/database.ts:DatabaseSeeder', '6efe8fb05923a55b4e32d30847250969d87bd367292b12e893ba9fcd6c4aa7f4', [
    'ssm:GetParameter',
  ]),
  gap('function:infra/dataSyncer.ts:DataSyncer', '3c215ebb7ff8e4c86aef66974ee68f921878325b54610d1c5774f18da50ef5bb'),
  gap(
    'function:infra/imageProcessor.ts:ImageProcessor',
    'f7bbbefdca6ac5807469cafe56cb856206b6ffdfe08dcb2ba2bd16bb4937ea15'
  ),
  gap('function:infra/mcp.ts:mcpHandler', 'b106329f68d1d3225ec735b12aff58943f1bdf1ae1b87d2c21fb8b2ac57d921e'),
  hostedOnly(
    'function:infra/reactArtifactTranspiler.ts:reactArtifactTranspiler',
    '8a8a3b6b8eac01bb2b72ba2df5e00ab76139d7588b5d0211e7f3069bde78dbb6',
    'Keeps @babel/standalone out of the hosted server function; self-host runs the same publish transpiler in-process when no transpiler function is named.'
  ),
  hostedOnly(
    'function:infra/remoteMcp.ts:remoteMcpHandler',
    '69d7d937077e31281f43012e903c58d74513036fd50296b764855fc6c90e1b70',
    'Isolates hosted custom-MCP egress outside the VPC; self-host runs the same RemoteMcpClient in-process by design.'
  ),
  hostedOnly(
    'function:infra/queues.ts:PublishThumbnailRenderer',
    'a250460c0bc75a4ff9c0176e6dd4655883ec598578667051d5ae2de9c911d441',
    'Renders publish thumbnails for the hosted-only publishThumbnailQueue, invoked synchronously by its handler; it packages a Lambda-only headless Chromium the self-host worker image does not ship.'
  ),
  gap(
    'logSubscription:infra/logMonitor.ts:forwardErrorLogs()',
    '9212883df5ec6e0a3f1a1ce73c5fd24cb37ab67ac51d1b966d48306d142840a0',
    ['lambda:InvokeFunction']
  ),
  gap(
    'notification:infra/buckets.ts:appFilesBucket.uploadComplete',
    '473f2f1a55c650ff22780d274eb8cee26c2358527d9d53e14f07efa465b5ac60'
  ),
  gap(
    'notification:infra/buckets.ts:historyImportBucket.notebookImportCompleted',
    'f98dd31eb2e21830384bf361ac1bd4d7cc5d9de6e4c094a16bd65c4f5a219ac2'
  ),
  gap(
    'notification:infra/buckets.ts:historyImportBucket.uploadComplete',
    'bff5a3458c45157d822d9f024567909a59363aae663deff22d3a248313a53834'
  ),
  gap(
    'notification:infra/emailIngestion.ts:emailIngestionBucket.emailReceived',
    '312fd4c0cde9c76be43efba5d0649ec3b8e1be04f5fc2e5484fa0ec6082bca03'
  ),
  gap(
    'notification:infra/queues.ts:fabFileBucket.uploadComplete',
    '3a9ff85b25c7ca1d977e78f699d80bf29b54f6a6e4a9d1c3385cbecaa12637f2'
  ),
  broker(
    'queue:infra/dlqAlarmHandlerDeadLetter.ts:DlqAlarmHandlerDlq',
    '1f154dd82d798f8212508c571b43a3326554ae0b9c1946887a067df54d053c17'
  ),
  gapBecause(
    'queue:infra/emailIngestion.ts:emailAnalysisQueue',
    '82241a076eb6546b878c577c4feceec8249829f80b15fe37c940453cbf04a626',
    'Enqueued only by the inbound-email parser, which consumes emailIngestionQueue, so nothing produces it on self-host. Wire both together if inbound email is ever supported.',
    ['bedrock:InvokeModel']
  ),
  broker(
    'queue:infra/emailIngestion.ts:emailAnalysisQueueDLQ',
    '3293f56dff623e68c9514a4305754db7930dabcab9adbc52eb71e63ccecc7c7b'
  ),
  gapBecause(
    'queue:infra/emailIngestion.ts:emailIngestionQueue',
    'eca1e78032e9e15270ee5b700519795fc33dac3bb4e0555238b8361358d5063f',
    'Filled only by the SES inbound-mail bucket notification, which self-host has no equivalent of. Registered in the manifest, but nothing produces or consumes it locally.',
    ['bedrock:*']
  ),
  broker(
    'queue:infra/emailIngestion.ts:emailIngestionQueueDLQ',
    'f44858b26f2ee8f4fb254d41d172e76694252114fb45ab805e510e34c3897f1a'
  ),
  gapBecause(
    'queue:infra/emailMarketing.ts:emailBatchQueue',
    '9bb0ee7e3968d3f36a60fd20dc231d858a450d00d39d728ab89f909da30a9565',
    'Fed only by the email job orchestrator (the emailJobQueue consumer), so it stays empty until emailJobQueue is wired. Wire the two together.'
  ),
  broker(
    'queue:infra/emailMarketing.ts:emailBatchQueueDLQ',
    'ff7a3dc9d711600848964bb4825fac5af480800f91d5018d6e02b08064a17d73'
  ),
  gapBecause(
    'queue:infra/emailMarketing.ts:emailJobQueue',
    '030d7fc859015e74cc3cf2d26af3dbe417f0cab306f60f91089e8b0a1e97e634',
    'The admin email-job start and send routes enqueue here, but no self-host consumer runs the email job orchestrator, so a started job never sends. Needs a consumer and an outbound mail provider decision.'
  ),
  broker(
    'queue:infra/emailMarketing.ts:emailJobQueueDLQ',
    '6d6a3df0afbdc622c4cac46865a7875da157e26a9f0d4295a491faf9ec1d2968'
  ),
  broker(
    'queue:infra/eventBus.ts:billingEventsDLQ',
    '26fa49be8bc393fcf3f9a55544b329a8cd750d920cade399bac04c8f662adc5f'
  ),
  broker(
    'queue:infra/eventBus.ts:completionEventsDLQ',
    '11ef24fc602f2961d178ba5a11d9e77451952305f129f4023a8d5b33882eedeb'
  ),
  broker('queue:infra/eventBus.ts:emailEventsDLQ', '89640933adf55a7c4b2f652b0af642da349c22f08b15a76086b9526925b2b277'),
  broker('queue:infra/eventBus.ts:pushEventsDLQ', '9675205f30ba0e4475576666a8df72743d21b4a07d58fc35474bdded3ac4ecbe'),
  broker(
    'queue:infra/eventBus.ts:moderationAlertsDLQ',
    '122aa6633fc75c70c1e6ade17d4ccf2eb13159ee43723a49ad48c4e805a29a46'
  ),
  broker(
    'queue:infra/eventBus.ts:notebookEventsDLQ',
    '6d141bd0d7ffdd58bd3868b5b89ce62a6aa5d3b2102ff88ae5a09215d74ec9ce'
  ),
  broker(
    'queue:infra/eventBus.ts:sessionEnrichmentDLQ',
    'afb741bc0a0d45baea9c5c3f0665664c72d01869c76cb22c2c1cdae9ff47035a'
  ),
  broker(
    'queue:infra/eventBus.ts:telemetryAlertRuleDLQ',
    '65f5b9e522854e4e0dc8eab7245b7e37acfc5ad1be8139a52be0d75d981b46a0'
  ),
  broker(
    'queue:infra/loopSchedulerDeadLetter.ts:loopSchedulerDlq',
    '5b85259ddd18160448733c9a2bd2ef7c29d0e10e07bf4e7f251839b86ff91994'
  ),
  gap(
    'queue:infra/queues.ts:agentContinuationQueue',
    'f3679675c20e58a3f392bb86e71ac6062002471fe70d8747a5a5085e590bda0f',
    [
      'bedrock:InvokeModel',
      'bedrock:InvokeModelWithResponseStream',
      'cloudwatch:PutMetricData',
      'events:PutEvents',
      'lambda:InvokeFunction',
    ]
  ),
  broker(
    'queue:infra/queues.ts:agentContinuationQueueDLQ',
    '6a36ae54a4e5ea35b9c34a06d407cee8281bcd6284eeeecf35d7c530dd0c6ffb'
  ),
  gapBecause(
    'queue:infra/queues.ts:agentProactiveMessageQueue',
    'b99fc057b49f1a93842d2d146f1aa50145b4f9edae9b3f0b35fabfcf90df0f33',
    'The session trigger-proactive-messages route enqueues here and no self-host consumer drains it, so triggered messages are never sent. The handler is in open core: candidate to wire.',
    ['bedrock:*', 'cloudwatch:PutMetricData']
  ),
  broker(
    'queue:infra/queues.ts:agentProactiveMessageQueueDLQ',
    '1990fa893bed28bef2523e156f10d9e0a787552590a76489415b59814359c2a9'
  ),
  gap('queue:infra/queues.ts:bobRunQueue', '6bd402d264994779792034bcdd606330585468567fb62b716abdea14f849afba', [
    'cloudwatch:PutMetricData',
    'execute-api:ManageConnections',
  ]),
  broker('queue:infra/queues.ts:bobRunQueueDLQ', '992ea82e88afb9edee954915d02a11a851268dc0059930f226609026a42b34aa'),
  wired(
    'queue:infra/queues.ts:dataLakeCleanupQueue',
    'd5ed8a1649f322b1e9b5e015588f2ed033a1f24d893737feb798cb407602dfed',
    {
      source: 'apps/workers/src/selfhost/dataLakeCleanupQueue.ts',
      symbol: 'registerDataLakeCleanupQueue',
      fingerprint: 'ac1bc0d0eb7e60650420fcafa0c8cc1ac44874cb0132365c3c41510631bca8a7',
    }
  ),
  broker(
    'queue:infra/queues.ts:dataLakeCleanupQueueDLQ',
    '501479ddcbfc73c175688c2151a627de14d2e3b900234a9c74d299f1fc75b7f2'
  ),
  wired(
    'queue:infra/queues.ts:dataLakeResearchQueue',
    'b3b12dbd5aec0465f546564f8e9328a07576dc4c506f99d49084793c5ce828f7',
    {
      source: 'apps/workers/src/selfhost/main.ts',
      symbol: 'queue:dataLakeResearchQueue',
      fingerprint: 'eb3679dffa7011eeec2d953d163759699004692c862f0e2e114e1485c187938e',
    },
    ['bedrock:InvokeModel', 'bedrock:InvokeModelWithResponseStream']
  ),
  broker(
    'queue:infra/queues.ts:dataLakeResearchQueueDLQ',
    '282597bb81f72e340915441f8a2556c94f86bc43be0eb76db1f625d2d052a5ec'
  ),
  wired(
    'queue:infra/queues.ts:dataLakeTaxonomyQueue',
    '11448d0703ae18f0100557d8459c01ef342d9a6feff42e0b4320c9d436f3aacf',
    {
      source: 'apps/workers/src/selfhost/main.ts',
      symbol: 'queue:dataLakeTaxonomyQueue',
      fingerprint: '765930664b1ef601d70999c2b5497ef57b3d8bf4c3d2527c4d4888d8f7d62763',
    }
  ),
  broker(
    'queue:infra/queues.ts:dataLakeTaxonomyQueueDLQ',
    '09d613eb6bffdc733600b1b2dbb9a68496671babcfb7a2b8769c84b5d65d9bbd'
  ),
  gapBecause(
    'queue:infra/queues.ts:deepAgentWakeQueue',
    '69126f266075c0909904ac978dc8455577bc679ccaedfaf6a5826b4cf6fabbca',
    'Deep agent enrollment (/api/deep-agent/spin) enqueues wakes, and self-host runs neither this consumer nor the wake cron, so an enrolled agent never wakes. The handler is in open core: candidate to wire.',
    ['bedrock:InvokeModel', 'cloudwatch:PutMetricData']
  ),
  broker(
    'queue:infra/queues.ts:deepAgentWakeQueueDLQ',
    '2daf534b0ed080ebdbaf3f323032db39f5ab06e345ebc0df5a73babd0f8c1bb8'
  ),
  wired(
    'queue:infra/queues.ts:driveDisconnectPurgeQueue',
    '2f0cfde1581ba6382ce839ae51ae11a3ea783f1e28435d474018bab2cf4536bd',
    {
      source: 'apps/workers/src/selfhost/main.ts',
      symbol: 'queue:driveDisconnectPurgeQueue',
      fingerprint: '3a446ca681a80e30bd4475b49445bfcab45fda0c14bad7d7b73c99c527a8aedf',
    }
  ),
  broker(
    'queue:infra/queues.ts:driveDisconnectPurgeQueueDLQ',
    'd72d0b74a0ba0a11eb344d09ea5e3a85f5d0ae99bb78d541f24e07b2bf1615c5'
  ),
  wired(
    'queue:infra/queues.ts:driveLakeIngestQueue',
    '8841bbefd901daffa2b2c9d69c0562b9800c3322fea89f623743780cdeecbc5f',
    {
      source: 'apps/workers/src/selfhost/main.ts',
      symbol: 'queue:driveLakeIngestQueue',
      fingerprint: 'dac1d1d8429de91ad9fe19e2cb7db1d02c54d6c5d804316109982a0379925e6f',
    }
  ),
  broker(
    'queue:infra/queues.ts:driveLakeIngestQueueDLQ',
    '936a38165a1530a6e2300096213886ea50250a8cc9d8f192e5877234d74ea18f'
  ),
  wired(
    'queue:infra/queues.ts:fabFileChunkQueue',
    '03d7a4aec250e5c2c7c9fb00ec695b28a0263762acddca9db258f4b790701942',
    {
      source: 'apps/workers/src/selfhost/main.ts',
      symbol: 'queue:fabFileChunkQueue',
      fingerprint: '42f096f1ba1b64a2d7c1f78be35826e4769fa41caa571dfee328163966c682c0',
    },
    ['cloudwatch:PutMetricData']
  ),
  broker(
    'queue:infra/queues.ts:fabFileChunkQueueDLQ',
    '2b6aa012fc0a6d78c33596eefa58420843fca1e3b9ded9937bd135741417e309'
  ),
  broker(
    'queue:infra/queues.ts:fabFileModerationDLQ',
    'ce56033be57c51e8824401b6f70e0dd04eba17a5255d6dc4214d69650a7f7a00'
  ),
  wired(
    'queue:infra/queues.ts:fabFileVectorizeQueue',
    '0bac1fdf98538cddbcb124db2ea6181f29f3cc9ed08897230624776fdfe4528a',
    {
      source: 'apps/workers/src/selfhost/main.ts',
      symbol: 'queue:fabFileVectorizeQueue',
      fingerprint: '2254b2851f989addb89b48a3d2c0da93ae9fddf9ad2c21ff33fcf2e74bfe856e',
    },
    ['bedrock:InvokeModel', 'cloudwatch:PutMetricData']
  ),
  broker(
    'queue:infra/queues.ts:fabFileVectorizeQueueDLQ',
    '2e3862991aa93a6c5edc3d625cb53fdf125b408f1b85d204208d5d5531b04195'
  ),
  wired(
    'queue:infra/queues.ts:generationCallbackQueue',
    '0a07c4175a2e9407483a75962577ed64429a317a6ded0f023e1e7d05c85c8d51',
    {
      source: 'apps/workers/src/selfhost/main.ts',
      symbol: 'queue:generationCallbackQueue',
      fingerprint: '325c0f51f6afaeac2c74c5263ecc139f9a7a16f2baeefe30d30168702dec5cab',
    },
    ['cloudwatch:PutMetricData']
  ),
  broker(
    'queue:infra/queues.ts:generationCallbackQueueDLQ',
    '607e33a0f2ca754239ec84faade9a017944a9a5cae23c90311bd349400107770'
  ),
  broker('queue:infra/queues.ts:generationJobDLQ', '0eb29387a6952921e713298ba6acf3cd1aef5f60d84e67cffe177843b714f38f'),
  wired(
    'queue:infra/queues.ts:generationJobQueue',
    '13d966d1e0c14eb72f2b8cfab3505d975e7602c70375551e58f45cc0e9bb5bf9',
    {
      source: 'apps/workers/src/selfhost/main.ts',
      symbol: 'queue:generationJobQueue',
      fingerprint: '97021612ee585f8a5ad752d6d6d83ff992b5050431a39000e692b75b5ecc304f',
    }
  ),
  wired(
    'queue:infra/queues.ts:githubLakeIngestQueue',
    'c0c8871a91462f7947cd839e5b2af837574936381c57ed06297dbc0f602793bd',
    {
      source: 'apps/workers/src/selfhost/main.ts',
      symbol: 'queue:githubLakeIngestQueue',
      fingerprint: 'c9ed906278ae72b2e2e3796486860dae1e892a44500cb16a161a5d9c1a1cc386',
    }
  ),
  broker(
    'queue:infra/queues.ts:githubLakeIngestQueueDLQ',
    '85d47c076cbe0cbf6f649423831607793f7c8e014bb946603b1252de412abf4c'
  ),
  wired(
    'queue:infra/queues.ts:githubLakeRevokeQueue',
    'aa31ce5ee69edebeddad12cbd9ef163d98589de091a5daa36a31cc434691264f',
    {
      source: 'apps/workers/src/selfhost/main.ts',
      symbol: 'queue:githubLakeRevokeQueue',
      fingerprint: 'da4e870b8ed04e3501f7a3ed6d0fd2afa7189dad2ddbe184e2f2f1abc11e4463',
    }
  ),
  broker(
    'queue:infra/queues.ts:githubLakeRevokeQueueDLQ',
    '4491856037e8f9226cdeb137466706aa7bc84abb90e191d01aef7f42424825d1'
  ),
  gapBecause(
    'queue:infra/queues.ts:generatedMediaPurgeQueue',
    '88d7e61becc82c064bd8cd57edf3f171a1f2c810534b623961e1b1dadce88276',
    'Optional. Notebook and message deletes hand it the generated media their request budget did not reach; with no URL set the leftovers are logged and dropped. The self-host templates declare it with a URL, as queue parity requires, but no self-host consumer is wired yet, so leftovers wait in the broker until one is.'
  ),
  broker(
    'queue:infra/queues.ts:generatedMediaPurgeQueueDLQ',
    'c2d58c32249e95e85b54c27855e71c6dc8512ff1fc4965a78013fd5eee539abc'
  ),
  gap('queue:infra/queues.ts:githubWebhookQueue', 'e566086f2287990ad2231a33ef60e86ad711b49866ece41d5eb0196c2020dfc9', [
    'import:@aws-sdk/client-cloudwatch',
  ]),
  broker(
    'queue:infra/queues.ts:githubWebhookQueueDLQ',
    'a2822aee5a83e5452e0217169125d1a7788fe9a5f4c78dada41fb6e4aa412fb9'
  ),
  broker('queue:infra/queues.ts:imageEditDLQ', '10c1a0580567d9b39e1c9547b6edccdbf9e9e6a71ea74c050e73f8da63190074'),
  wired(
    'queue:infra/queues.ts:imageEditQueue',
    'd2a31074b8c1cf356db896a58290649f278e7542f91b81e2e622a7b19bb202d4',
    {
      source: 'apps/workers/src/selfhost/main.ts',
      symbol: 'queue:imageEditQueue',
      fingerprint: '2372b816b38b93cb97c3693727f7c7d2f679c2fbda061e8fc6ec2ba3cad56ae7',
    },
    ['bedrock:*']
  ),
  broker(
    'queue:infra/queues.ts:imageGenerationDLQ',
    'e5555dbe58ec90c0fe40c11b46fab25d491c21b2e0e4db14a8bd75bb24684051'
  ),
  wired(
    'queue:infra/queues.ts:imageGenerationQueue',
    'ff941a4b38d70a60d3bc4bbe2e28936dd32df2baf7500727e565fe53dc50b0f8',
    {
      source: 'apps/workers/src/selfhost/main.ts',
      symbol: 'queue:imageGenerationQueue',
      fingerprint: '6b7886af6f6d2c78d269a16665f9d0db23b7eb348e43b097896126aea477445c',
    },
    ['bedrock:*']
  ),
  gapBecause(
    'queue:infra/queues.ts:lakeInconsistencyModelQueue',
    'b9b68e4035cfa152983a37c7507f735e7497bbdfee2c5ba5fc7df5a26a6320d1',
    'Optional. Reached only from the inconsistencies route behind the off-by-default EnableLakeModelInconsistencyDetection flag, which refuses the run when no URL is set. Leave it unset on self-host until a consumer is wired.'
  ),
  broker(
    'queue:infra/queues.ts:lakeInconsistencyModelQueueDLQ',
    'cd3631e1e06de7bbf8bef82bac2e6c518b0f9a2cedd0881211fad77de5b969f7'
  ),
  wired('queue:infra/queues.ts:lakeMemoryQueue', '35e0dcaa10684e6d3956da990b8f30a4ef0467fd14d0fac09d9fe9e4b3c3230f', {
    source: 'apps/workers/src/selfhost/lakeMemoryQueue.ts',
    symbol: 'registerLakeMemoryQueue',
    fingerprint: 'f98f5ba76b35cde5bd0bf1761073dbe768a4d2fece50367293e1b6fee8fe2ea1',
  }),
  broker(
    'queue:infra/queues.ts:lakeMemoryQueueDLQ',
    'a5535487412403460d4967339946bd72fac438a859cb10bc0d71ea3a8c24d256'
  ),
  gap(
    'queue:infra/queues.ts:libreoncologyAudioRenderQueue',
    '08339b274b3dfb667e2ec7747bec95ff084ea38f2108f9e06d3a423ea716c205'
  ),
  broker(
    'queue:infra/queues.ts:libreoncologyAudioRenderQueueDLQ',
    '2ee2385d94d02b314ad0029cadb2c26a937f5a674ff43eb5a82816c228b00b6c'
  ),
  gapBecause(
    'queue:infra/queues.ts:loopDispatchQueue',
    '9ae7fccce5765c9b24d5797bf273152fc97c5b9d7a66bb63af7e1442b1515553',
    'Loop routes and the agent executor request an immediate loop dispatch here. Self-host runs neither this consumer nor the loop scheduler it complements (loopSchedulerCron), and the request skips quietly without a queue URL, so it is not registered in the self-host manifest. Wire both together.',
    ['execute-api:ManageConnections', 'lambda:InvokeFunction']
  ),
  broker(
    'queue:infra/queues.ts:loopDispatchQueueDLQ',
    '0ebdf7d8c466377b782c34b6a97e71824fc03db0ddcd74183d27791d363342d6'
  ),
  wired(
    'queue:infra/queues.ts:notebookCurationQueue',
    'e373b5d8e5bc82b36c1bcf964226289fdca8ccfd82b23a5826d7f816d810ac4c',
    {
      source: 'apps/workers/src/selfhost/notebookCurationQueue.ts',
      symbol: 'registerNotebookCurationQueue',
      fingerprint: '4d8e7102f761fcacab16d9b9c059643b39ad36f1732c1af9ea90babe1f9abe4e',
    },
    ['bedrock:*']
  ),
  broker(
    'queue:infra/queues.ts:notebookCurationQueueDLQ',
    '5ec9eb83c70f34e66f4239d3a8366d9d6d0133d012e3d194d2131078a9721bec'
  ),
  gap(
    'queue:infra/queues.ts:optihashiRunCompletionQueue',
    '22030c6b30647690914a99ed325f112dbccad064066f394778eea81a0c7ef4ce',
    [
      'bedrock:InvokeModel',
      'bedrock:InvokeModelWithResponseStream',
      'cloudwatch:PutMetricData',
      'execute-api:ManageConnections',
    ]
  ),
  broker(
    'queue:infra/queues.ts:optihashiRunCompletionQueueDLQ',
    '37a2dc491c730c2bc828b7b2d5b578d986d6bd4d6f8ae22f14115fa2d7795402'
  ),
  broker(
    'queue:infra/queues.ts:overwatchAnalyticsEmitDLQ',
    '5120b954b3a825127cd58bafc1ac1061b4f74244cdfdcc9ba03151bc60a59cd6'
  ),
  gap(
    'queue:infra/queues.ts:overwatchAnalyticsQueue',
    '44b3f4dcc91fde174f748003a4b99826ef8d83588e7f061de6b119fc0fc627e1',
    ['cloudwatch:PutMetricData']
  ),
  broker(
    'queue:infra/queues.ts:overwatchAnalyticsQueueDLQ',
    '48d2eb528668fa78a4afbc6df9740bd92ac527dc969f20966da54ac373072e04'
  ),
  hostedOnly(
    'queue:infra/queues.ts:publishThumbnailQueue',
    'cd0a21e4bdc25554952cb0936950b08f620f25d0780273ca7ffde985c2a209b4',
    'Owner-only publish thumbnails render in a Lambda-packaged headless Chromium; the self-host worker image ships no browser, so publish skips the enqueue and cards keep their generated cover.',
    ['lambda:InvokeFunction']
  ),
  broker(
    'queue:infra/queues.ts:publishThumbnailQueueDLQ',
    'a1b84e4b8d1c2da1390507f0e1bdd7a567c77e5390ede903ca583acdfdbe87d2'
  ),
  gapBecause(
    'queue:infra/queues.ts:callableFunctionCallQueue',
    '3a4962ab3bd5c171403f265dd43d7d0e0775752b9ceaa320d6fa0f706189f38c',
    'Asynchronous function calls are not wired on self-host: the broker declares the queue but nothing consumes it, so an async invoke answers 503 and a synchronous call still runs.',
    ['lambda:InvokeFunction']
  ),
  gapBecause(
    'queue:infra/queues.ts:callableFunctionCallQueueDLQ',
    'f939d07fd88701b31fed10da4b2388692f410bd56fa4884c4711c95514c92140',
    'Dead-letter queue of callableFunctionCallQueue, which is not wired on self-host.'
  ),
  wired(
    'queue:infra/queues.ts:questExportQueue',
    'f400bd268ecb6064015ec5c99a1e93e90c91c5bc02bc8768aa3daef45d252ed0',
    {
      source: 'apps/workers/src/selfhost/questExportQueue.ts',
      symbol: 'registerQuestExportQueue',
      fingerprint: '3dddcce0b838668ed665ee39483b2082294bd14b98c70fddee91736b638147bd',
    },
    ['bedrock:InvokeModel']
  ),
  wired(
    'queue:infra/queues.ts:accountDataExportQueue',
    '21e8d01247c07f7b74c622887b5b2df753382c47473f6eddd590e30609a54439',
    {
      source: 'apps/workers/src/selfhost/accountDataExportQueue.ts',
      symbol: 'registerAccountDataExportQueue',
      fingerprint: 'de56c6ae60e8ab28932b6554f84f5ff06d4e4ee1558c9bff95592c25fee263fb',
    }
  ),
  broker(
    'queue:infra/queues.ts:accountDataExportQueueDLQ',
    '8234bb46aa2d71c0b2303134eb96ad2918c4735483c21631faa46b1b27736d60'
  ),
  // The erasure also deletes callable function data: the data bucket when hosted, the files bucket on self-host.
  wired(
    'queue:infra/queues.ts:accountErasureQueue',
    '5530bbf74df029a5a6885064ac889e83be76dd01fce79b0e717a62f495363b6e',
    {
      source: 'apps/workers/src/selfhost/accountErasureQueue.ts',
      symbol: 'registerAccountErasureQueue',
      fingerprint: '68698ad5077ecc9136ef3aecb7aa9ccf78d47607ed2c5cb832ce8dd873551668',
    }
  ),
  broker(
    'queue:infra/queues.ts:accountErasureQueueDLQ',
    'da82b9fa7a98f66e46005d88d97905d0c836e11b20ff2a737e08aa3b948594b6'
  ),
  broker(
    'queue:infra/queues.ts:questExportQueueDLQ',
    '25de3f067cc3dbb3aa93798220af65df41849f0baad7ef6cd008e56706335966'
  ),
  broker('queue:infra/queues.ts:renderJobDLQ', 'e1f19aaf06fd6c17528906c2932480b7f10810779ba40ac2bad84885cd2c40f6'),
  gapBecause(
    'queue:infra/queues.ts:renderJobQueue',
    '7c16ef5e8436376ea6e5b246f1965979fe7c60e0034b0d5db07c7cb0a4093e41',
    'Drained by the render worker (apps/workers/src/render/main.ts) as its own process: the hosted RenderWorker Fargate service, the render-worker compose profile or the chart renderWorker Deployment, not the self-host worker.'
  ),
  wired(
    'queue:infra/queues.ts:researchEngineQueue',
    '7f50a7a5a03ac7ec1b2ce387d08e4592374370c29622efa3389921aaf07d90dc',
    {
      source: 'apps/workers/src/selfhost/main.ts',
      symbol: 'queue:researchEngineQueue',
      fingerprint: 'bbd09d43d7096abe0363dd2cf3ab6d99b9354a72a184ec718b670e14aaff3495',
    },
    ['bedrock:*']
  ),
  broker(
    'queue:infra/queues.ts:researchEngineQueueDLQ',
    'fc9787d34e6471af94a399dd6b53d266f1dd1d037fb591d7731ef8edec35d78d'
  ),
  wired(
    'queue:infra/queues.ts:riskEvidenceQueue',
    '744a05c568e64c7906e08892f3738cb30eb4511f45007108e4bb2f14dbb46fd8',
    {
      source: 'apps/workers/src/selfhost/riskEvidenceQueue.ts',
      symbol: 'registerRiskEvidenceQueue',
      fingerprint: '50eb5a8edbe03609e3a1c82a890052768effa06caf7cdac531dc833eafd1f8d3',
    },
    ['cloudwatch:PutMetricData', 'import:@aws-sdk/client-cloudwatch']
  ),
  broker(
    'queue:infra/queues.ts:riskEvidenceQueueDLQ',
    'c0f2898d8395eaa08e1c942c2697bdb2180b5d7ea4ce4cb969ae1411db1659fc'
  ),
  gap('queue:infra/queues.ts:slackExportQueue', 'fe0ef7190408dc65810965c0ffd2ded8387c7be4d311e54dff7764de7c36b6d3'),
  broker(
    'queue:infra/queues.ts:slackExportQueueDLQ',
    'e6f709c7a77ad92a6420578b8802c7199d3580045da4a245ec379dca2b2f2a84'
  ),
  gapBecause(
    'queue:infra/queues.ts:sreFixQueue',
    'd0063a218bc3bec98f4b47e02f5466beb82cd9c7d0e86dd4f6ded35d1a9fbf7e',
    'Reached from the SRE Slack approval path and, on hosted, an EventBridge rule. Part of the SRE pipeline with sreJobQueue, which self-host does not run; decide the two together.'
  ),
  broker('queue:infra/queues.ts:sreFixQueueDLQ', '209afa13455584e3d213f4664f8bb372f97c4047b441a13c140c10a2d3b9950c'),
  gapBecause(
    'queue:infra/queues.ts:sreJobQueue',
    '7c4703bd9e278e6e0299c7089444134882df944afd3f8ab9e73d99350641e6ff',
    'Not registered. The admin SRE rerun/retry routes and the GitHub SRE webhook enqueue here; the handler needs Bedrock and CloudWatch, which self-host does not provide.',
    ['bedrock:InvokeModel', 'cloudwatch:PutMetricData']
  ),
  broker('queue:infra/queues.ts:sreJobQueueDLQ', '37a9ace9b78c31a34324c565734ddad57f611e999c69c55b2052ed020cca1435'),
  gap('queue:infra/queues.ts:tavernHeartbeatQueue', '5ece4ce114a9900aeb8e5ce9f67c415d42d1623c8a3bdf99098e93ee613294f4'),
  broker(
    'queue:infra/queues.ts:tavernHeartbeatQueueDLQ',
    '3f2e2017042d9cc8ad66385424a377b2e04b2f1d137b3fcd2b229f1d277966b7'
  ),
  gapBecause(
    'queue:infra/queues.ts:webhookDeliveryQueue',
    'e81661d58bda4809d7f7ec3c594958d0c666c67be6691b0ee50ca0bf0cbd9704',
    'Not registered, so the webhook retry and replay-dlq admin routes answer 503. The handler is in open core: it needs a self-host consumer before the queue is registered.',
    ['cloudwatch:PutMetricData']
  ),
  broker(
    'queue:infra/queues.ts:webhookDeliveryQueueDLQ',
    '489b16bdceaf15867423fcbfab9344b5e36cefcdbd6473c595f6604d440ad271'
  ),
  gapBecause(
    'queue:infra/queues.ts:whatsNewGenerationQueue',
    '23b36c285cc71b30ab064a426811df2ba69ccfc2eeb7277d3a68d3e301f980b3',
    'Not registered. whatsNewJob.dispatch consumes release notes and admin-triggered highlights; self-host has no release-notes pipeline or highlights consumer.',
    [
      'bedrock:InvokeModel',
      'bedrock:InvokeModelWithResponseStream',
      'cloudwatch:PutMetricData',
      'import:@aws-sdk/client-cloudwatch',
    ]
  ),
  broker(
    'queue:infra/queues.ts:whatsNewGenerationQueueDLQ',
    'e57a7345766ccd52531a45ce89ad2c994bc132aae123cf9664c62a15dad70b47'
  ),
  broker(
    'queue:infra/revenueSnapshotDeadLetter.ts:revenueSnapshotDlq',
    '6b4ff907a677f86b5db131e60079a1445afd42233fe2beafe7c7f559f40fb3d8'
  ),
  broker(
    'queue:infra/subscriptionReconciliationDeadLetter.ts:subscriptionReconciliationDlq',
    '6d2d2515f57c092ed1bafbe88f2c9600452ca373d8a5ef1cc16427e2377bfc2b'
  ),
  broker(
    'queue:infra/serviceHealthAlarms.ts:ServiceHealthAlarmHandlerDlq',
    'e4bb21872791c985702b536156f97761b31bd8076566645850b9e6d87646ab6f'
  ),
  broker(
    'queue:infra/waf.ts:WafAlarmSlackHandlerDlq',
    'f2961ff5df989be1ef7ddf10631fe2499d4458ea709faca15171de84142a2fd5',
    ['ssm:GetParameter']
  ),
  broker(
    'queue:infra/youngAccountSpendAlertDeadLetter.ts:youngAccountSpendAlertDlq',
    '77189040e671528984cff4b4757e28ca0d661a8e8215c70eb12d14eb021fc69f'
  ),
  broker(
    'queue:infra/cloudScanDeadLetter.ts:cloudSecurityScanDlq',
    'ebb4d665a7729e8eeb32f3e0230f05cdc2ed1a459808e761e14f28e85502fa83'
  ),
  broker(
    'queue:infra/apiProbeDetectorDeadLetter.ts:apiProbeDetectorDlq',
    '140899e5b0b073d0e57b8353215bab0e047fd5458b964a2a5d759174d3383008'
  ),
  broker(
    'queue:infra/spendMonitorDeadLetter.ts:spendMonitorDlq',
    'b6f7ca530bcea6691fd948bea6ca89c12ace90abbba2631120a48fbac98ec9b1'
  ),
  broker(
    'queue:infra/signupGrantHeldReleaseDeadLetter.ts:signupGrantHeldReleaseDlq',
    '1aa01eecb12a81321f3b5a4453092ea1c004098ec01547ed064f28dbe7f8443e'
  ),
  broker(
    'queue:infra/detectionClearCaseDigestDeadLetter.ts:detectionClearCaseDigestDlq',
    'f83eb16c37a141c25e17c768a939e744fff90efce6d44f32f282a307f20af173'
  ),
  gap(
    'schedule:infra/cron.ts:detectionClearCaseDigest',
    '466df47522de50957182508c7778e482dcaba74ce6cd2da8b5fc2956599d9965'
  ),
  gap(
    'schedule:infra/cron.ts:accountCampaignSweep',
    'e37394d28f077a8dd1deb4aa515d9725c842a2fca4c499d70686394b3aecc8df',
    ['cloudwatch:PutMetricData']
  ),
  wired('schedule:infra/cron.ts:adminAuditAlerts', '04658f24924191ddf2f9a623227dd6a6e5f0363da47e9258963c4155e8807125', {
    source: 'apps/workers/src/selfhost/adminAuditAlerts.ts',
    symbol: 'registerAdminAuditAlerts',
    fingerprint: 'c3d09ab1645e180de73018af05a50b748c27dffcb699ccd1535be774c1359ab6',
  }),
  wired(
    'schedule:infra/cron.ts:oauthAbuseAutoBlockCron',
    'e4399e8e8cafe275ff4b69d394da0d45e0f0df116fbb6c0f3615471137f56dd5',
    {
      source: 'apps/workers/src/selfhost/oauthAbuseAutoBlock.ts',
      symbol: 'registerOauthAbuseAutoBlock',
      fingerprint: 'f421e8a8e1984b196879bc7706dd98c72e4e4f181c08d64f0a6cee857fb5c304',
    }
  ),
  wired(
    'schedule:infra/cron.ts:agentExecutionAbandonedSweep',
    'ac11a1a079258ebb6973aaa21f681df6dba4b7d165eb3c2d1b84c64a712f689c',
    {
      source: 'apps/workers/src/selfhost/abandonedExecutionSweep.ts',
      symbol: 'registerAbandonedExecutionSweep',
      fingerprint: '2d305238c11a974e7bed4c70116beab12108402fa7dc0320906e99e3949d9ebc',
    },
    ['cloudwatch:PutMetricData', 'import:@aws-sdk/client-cloudwatch']
  ),
  gap(
    'schedule:infra/cron.ts:agentProactiveMessageCron',
    'a3a4b54741874e42badb485d6e9a0d412375149b86f6dc7289327a318470c46e'
  ),
  wired(
    'schedule:infra/cron.ts:apiKeyBaselineCalculation',
    'fd2624252ca380b8c53718c9b45f68f3d2856d0bf53ddeeb10c00071ac259b7c',
    {
      source: 'apps/workers/src/selfhost/apiKeyBaselineCalculation.ts',
      symbol: 'registerApiKeyBaselineCalculation',
      fingerprint: '0c849457ddc4e06c07e6ad9a52d4098359838ad885f25824720da1795e75e606',
    }
  ),
  wired(
    'schedule:infra/cron.ts:apiKeyExpiryReminder',
    'eaa44ab396eae3a7eb626399d4eea9d9422e49fbaa8ca2954e709943884aad4a',
    {
      source: 'apps/workers/src/selfhost/apiKeyExpiryReminder.ts',
      symbol: 'registerApiKeyExpiryReminder',
      fingerprint: '88f92b22b4d4bed4a56a77257f26d61a3117bdaad6a396a730a3b4133ecc8bea',
    }
  ),
  hostedOnly(
    'schedule:infra/cron.ts:attackSimulationCron',
    '71d4faa97adf27b88847a5b1ef48769b3414cf0b6a500e596839a8aef4fb6661',
    'Inspects the hosted cloud account or dispatches hosted CI; not applicable to a portable deployment.'
  ),
  hostedOnly(
    'schedule:infra/cron.ts:CloudSecurityScan',
    '65df1174757bfcf9cc0c3d915c91997199c6d68252aa1f5f56c474af6c8cbf19',
    'Inspects the hosted cloud account or dispatches hosted CI; not applicable to a portable deployment.'
  ),
  gap(
    'schedule:infra/cron.ts:completionSequenceSweep',
    '9354c84141cab4bf005bcf4305d33174e96bfa55074217229e663c959482a9aa'
  ),
  wired(
    'schedule:infra/cron.ts:creditHoldSweep',
    '481820fc52bb04b27b3514b324c60db8b32a8790f97b9e141e9f8ffe173d2508',
    {
      source: 'apps/workers/src/selfhost/creditHoldSweep.ts',
      symbol: 'registerCreditHoldSweep',
      fingerprint: 'd5a06717fc21aeaaabc32cfbb3bd759dffe2f779c877d2c12481a13e5c007e2a',
    },
    ['cloudwatch:PutMetricData', 'import:@aws-sdk/client-cloudwatch']
  ),
  wired('schedule:infra/cron.ts:creditLotSweep', '9a4d4c5b1090b83c10b786a96c099f85a46a83e453d281397bf682322e9687db', {
    source: 'apps/workers/src/selfhost/creditLotSweep.ts',
    symbol: 'registerCreditLotSweep',
    fingerprint: 'a8c89b47317a1c5821c18a6b5769c2bb20b64c1bafe69660994db5827757c7bd',
  }),
  wired(
    'schedule:infra/cron.ts:creditPurchaseReconciliation',
    '8a6b825497fd02ad28f290606601028b9793503852224044f05a9428aef14767',
    {
      source: 'apps/workers/src/selfhost/creditPurchaseReconciliation.ts',
      symbol: 'registerCreditPurchaseReconciliation',
      fingerprint: 'c22db348c12bb6a0d38bf36e8568a868cc26baa9cc64a4e5cb68fda52aa87124',
    },
    ['cloudwatch:PutMetricData', 'import:@aws-sdk/client-cloudwatch']
  ),
  hostedOnly(
    'schedule:infra/cron.ts:dailyUserActivityReport',
    '1e9b27474272df92cf558eadd3bff130926dc2129b3d4a48cd76c339abea5327',
    'Hosted production analytics report; not applicable to a portable deployment.'
  ),
  wired(
    'schedule:infra/cron.ts:dataLakeBatchReconcile',
    '87a0cd41f34bf54a878b829a4f0c241811c5045f9896ca2f67ff77aa40efaf92',
    {
      source: 'apps/workers/src/selfhost/main.ts',
      symbol: 'schedule:dataLakeBatchReconcile',
      fingerprint: '5e6cb43b6c66114c5bf7387f57b8aa484dcba8e912359ec657351819b86761e7',
    },
    ['cloudwatch:PutMetricData']
  ),
  wired(
    'schedule:infra/cron.ts:dataLakeResearchScheduleCron',
    'e45d27e21be312f1209bdec39f76c9e0fcf2cab3ab76c6b8a231236337dca09a',
    {
      source: 'apps/workers/src/selfhost/main.ts',
      symbol: 'schedule:dataLakeResearchSchedule',
      fingerprint: '34dbc640edb627ad3888cbc40e4e68fbeaa60ccd254aad12c7e93367b8a4df69',
    }
  ),
  gap('schedule:infra/cron.ts:deepAgentWakeCron', 'e9867f5b7792946e51b87635271637eb2d319210f901ee8ac5d6d65235293e6f'),
  wired(
    'schedule:infra/cron.ts:driveLakeResyncPoll',
    '9300e2fbe8dbece99dece3cf8a3bba6a5c7e58bd12580920dd17f03c3243771c',
    {
      source: 'apps/workers/src/selfhost/driveLakeResyncPoll.ts',
      symbol: 'registerDriveLakeResyncPoll',
      fingerprint: 'c64f9756d199dc8adebf0f39e59614318deb2b456bf65c929b3f73268b1c3ad3',
    }
  ),
  gap(
    'schedule:infra/cron.ts:emailCampaignScheduler',
    'ee247038b12ce49f0d07d034f5133583aa94a27246159b623fa2101184eaecd8'
  ),
  wired(
    'schedule:infra/cron.ts:generationJobSweep',
    '271a3c910b238b8cb993ab8105a7cb6b3b4bf1e03fd88ef58013d8513f1e5c22',
    {
      source: 'apps/workers/src/selfhost/generationJobSweep.ts',
      symbol: 'registerGenerationJobSweep',
      fingerprint: '687b207c61a761f05b0b3b4fff8fc14f3458f119071153de2fd2723979f119f8',
    }
  ),
  wired(
    'schedule:infra/cron.ts:githubLakeReconcile',
    '1344a852f5377ce96402c1f019a4b146672112a7e58eb3bfc321fb5417e2fafd',
    {
      source: 'apps/workers/src/selfhost/githubLakeReconcile.ts',
      symbol: 'registerGitHubLakeReconcile',
      fingerprint: '28fa72e17231df491e249d4e4d5fd0d19023022e7e4e52fde5f9f16e1781cecd',
    }
  ),
  wired(
    'schedule:infra/cron.ts:helpDatalakeIngest',
    'b53b722fca52e07578ddeadb0307ba1e3300d8dd67c1f636b32e04756578c057',
    {
      source: 'apps/workers/src/selfhost/helpDatalakeIngest.ts',
      symbol: 'registerHelpDatalakeIngest',
      fingerprint: 'ca737f233283cb1a64a2bddd0baad7bc5b2f47b6eb1cdd1e5f0cee226e01c2dc',
    },
    ['bedrock:InvokeModel']
  ),
  wired(
    'schedule:infra/cron.ts:integrationHealthCheck',
    '079dd8fe0ee8d7210c22ae4175a6e71481cd992b64957d687d7e3cde72d4b633',
    {
      source: 'apps/workers/src/selfhost/integrationHealthCheck.ts',
      symbol: 'registerIntegrationHealthCheck',
      fingerprint: '8db42864301d582151bd835a485f99e2d3c5a5a48241e198a9d7e09089f07523',
    },
    ['cloudwatch:PutMetricData']
  ),
  wired(
    'schedule:infra/cron.ts:lakeConnectorOrphanReap',
    '80a5f8ce418e85a607b4ca901c2eafa43fd36b2ea587fb90e9de307d160321e9',
    {
      source: 'apps/workers/src/selfhost/lakeConnectorOrphanReap.ts',
      symbol: 'registerLakeConnectorOrphanReap',
      fingerprint: '2f90eb27924b7d29b3d80505ff3c393740947f1dcc92ff289dec31aba793f335',
    }
  ),
  wired(
    'schedule:infra/cron.ts:lakePlaceholderSweep',
    '9b0263a0d3cee117e382ea940dd0ffdd0714cf3c8ed7fe85938f0a4727d0fc08',
    {
      source: 'apps/workers/src/selfhost/lakePlaceholderSweep.ts',
      symbol: 'registerLakePlaceholderSweep',
      fingerprint: 'f403f3df8fef0af55dd1fdc9d04b7c0c8fa4ada940659a6acd8a887986fda117',
    }
  ),
  wired(
    'schedule:infra/cron.ts:lakeHealthSweep',
    '21f2d4af62238544a569969b4e93a1173083630b0cf97d397e792ffb0ea2cbc7',
    {
      source: 'apps/workers/src/selfhost/lakeHealthSweep.ts',
      symbol: 'registerLakeHealthSweep',
      fingerprint: '7b707156b4804bef2a829d784bbdfd104cef6765680ebd323909880c82456e34',
    },
    ['cloudwatch:PutMetricData', 'import:@aws-sdk/client-cloudwatch']
  ),
  wired(
    'schedule:infra/cron.ts:lakeInconsistencySweep',
    'dc8c8858e3a25f94f2c570bb5f15c04678b92e6d408c096bead33d9542d02b49',
    {
      source: 'apps/workers/src/selfhost/lakeInconsistencySweep.ts',
      symbol: 'registerLakeInconsistencySweep',
      fingerprint: 'd1e27a485506840b87ec42b02a47573e744ca7e02c5a28316506a2d57dcdf816',
    },
    ['cloudwatch:PutMetricData', 'import:@aws-sdk/client-cloudwatch']
  ),
  gap('schedule:infra/cron.ts:loopSchedulerCron', 'a5ffbfbb139549e03ba11374d144925bc6e41e60e3a3cebe793ce296f91f0c34', [
    'execute-api:ManageConnections',
    'lambda:InvokeFunction',
  ]),
  wired(
    'schedule:infra/cron.ts:modelDiscoveryCron',
    '4ea3219af0c823afc35e74c63ec8b5ba1758913bba612f7b1d596bd20c803568',
    {
      source: 'apps/workers/src/selfhost/main.ts',
      symbol: 'schedule:modelDiscovery',
      fingerprint: '71026207c888c8ba0a65f6f6939c2641d842c50f577c8159b3f3d8c8b64932ab',
    },
    ['bedrock:GetFoundationModelAvailability', 'bedrock:ListFoundationModels', 'cloudwatch:PutMetricData']
  ),
  gap(
    'schedule:infra/cron.ts:dataLakeVectorIndexKeepWarm',
    '06afa3db4ddd9744e2e7538918c49d5cc9d38523042a51fd62b4b222e7de84c8'
  ),
  gap(
    'schedule:infra/cron.ts:disposableDomainRefresh',
    'f0ef26dc174828ff47549512fda2780a4941250bf877423afb5a9abfd4c5b3a0',
    ['cloudwatch:PutMetricData']
  ),
  // Works the holds the refresh above makes possible (rule, then the advisory assessment), so it ports with it.
  gap(
    'schedule:infra/cron.ts:signupDomainHoldTriage',
    '58715a03cfc182b5685aeb9aa6bde27646287090466a5a538a8738da443672dc'
  ),
  gap(
    'schedule:infra/cron.ts:modelDiscoveryStalenessCron',
    '61bad328539092eafcda27d2de743b178c4c8a162835c53e4c4d59e6d512fda4',
    ['cloudwatch:PutMetricData', 'import:@aws-sdk/client-cloudwatch']
  ),
  hostedOnly(
    'schedule:infra/cron.ts:providerUsagePoll',
    '5df642fd0820172d0d9c810a259efa64c69931ccc235fd58173d1cb4529749d9',
    'Publishes provider-reported spend to hosted CloudWatch alarms on monitored stages; no local metric or alarm destination is configured.',
    ['cloudwatch:PutMetricData', 'import:@aws-sdk/client-cloudwatch', 'ssm:GetParameter']
  ),
  wired(
    'schedule:infra/cron.ts:questTimeoutSweep',
    'a7cfdb27747fc111ccd2f0ab0b86eec38cec76af1d128772e30400c4c7f677a4',
    {
      source: 'apps/workers/src/selfhost/questTimeoutSweep.ts',
      symbol: 'registerQuestTimeoutSweep',
      fingerprint: 'd51aeb7871d0b24b9fe6052862370e617e4d16b8f660adf0f5fd81e2d5465a7d',
    },
    ['cloudwatch:PutMetricData', 'import:@aws-sdk/client-cloudwatch']
  ),
  wired(
    'schedule:infra/cron.ts:realtimeConnectionSweep',
    'bf66e36c3cbd4db57c4a212cee8521ba98d9fc3baf15c168560229e045209f7d',
    {
      source: 'apps/workers/src/selfhost/realtimeConnectionSweep.ts',
      symbol: 'registerRealtimeConnectionSweep',
      fingerprint: '786cca0d3f334531b90d437cb49f4e4335b24989be24bfead1845eda9fb0e380',
    },
    ['execute-api:ManageConnections']
  ),
  wired(
    'schedule:infra/cron.ts:referralRewardRelease',
    'ff795bcb52cfe53727e23f141e7a58258aa15cb71f7d359a171ce299ccab3e8b',
    {
      source: 'apps/workers/src/selfhost/referralRewardRelease.ts',
      symbol: 'registerReferralRewardRelease',
      fingerprint: 'f09c7a4636a708ef49fae2c8166825ab51457c5abf7a5b017b216b4c458e3200',
    }
  ),
  gap('schedule:infra/cron.ts:revenueSnapshot', 'd184140246168ea1e50d43b061ac5aeb6d19303d051c7112d5139972fad2fb07'),
  gap(
    'schedule:infra/cron.ts:subscriptionReconciliation',
    'e872712a89933b5d3d3dbf7dfc48b47e1eb8a1cec289cba4cb67b9a94c12370f',
    ['cloudwatch:PutMetricData', 'import:@aws-sdk/client-cloudwatch']
  ),
  wired('schedule:infra/cron.ts:scheduleTaskCron', 'e54147287d6495b6bd8026e41cc0ff88788bdbceb50c22dbc1365671f2381007', {
    source: 'apps/workers/src/selfhost/taskScheduler.ts',
    symbol: 'registerTaskScheduler',
    fingerprint: 'f394d8b0c0847bf801d80443d57e8f46a220a037cc7a0484d9f9d39365c5206e',
  }),
  gap(
    'schedule:infra/cron.ts:secretRotationNotifier',
    'b08cb8fcd66c894b02b20d6c8608c976aa487af8acf7b81fac81bb7f57d680ab'
  ),
  hostedOnly(
    'schedule:infra/cron.ts:securityScanScheduler',
    'cd3deb3220e1886a4a4c86ae5f308e3c78caf1529560a678127a5de1db3a832d',
    'Inspects the hosted cloud account or dispatches hosted CI; not applicable to a portable deployment.'
  ),
  gap('schedule:infra/cron.ts:signupRiskSweep', 'db9c9387c5f1324ea40f0395e555f25eb973d9e2b1604cebf01245fc52f14035', [
    'cloudwatch:PutMetricData',
    'import:@aws-sdk/client-cloudwatch',
  ]),
  wired(
    'schedule:infra/cron.ts:skillMarketReviewSla',
    '697ac5832f8ddde3e173f89d1b8dde98f233da8187f3babf59abe26f215867c9',
    {
      source: 'apps/workers/src/selfhost/skillMarketReviewSla.ts',
      symbol: 'registerSkillMarketReviewSla',
      fingerprint: 'ae0a54d14fe11d85386d43d6724cd8b56cb98f3639f1433ae32e24561e0dabdd',
    }
  ),
  wired(
    'schedule:infra/cron.ts:spendReconciliation',
    '267920db2c33f4af2eab1acd0ae95c80f7d270ab8a7b3c21bd3aa37567c6f8c1',
    {
      source: 'apps/workers/src/selfhost/spendReconciliation.ts',
      symbol: 'registerSpendReconciliation',
      fingerprint: 'ca9cbea76249daab2f0359e7faecad3f4dcd80c3269a0481a74e9a69a41a6d8b',
    },
    ['cloudwatch:PutMetricData', 'import:@aws-sdk/client-cloudwatch', 'ssm:GetParameter']
  ),
  wired(
    'schedule:infra/cron.ts:storageReconciliation',
    '6e8b811bad633ae1d6acdf8728ff40f7a5131e0c9597cfb4d5c5273d8f96fa7c',
    {
      source: 'apps/workers/src/selfhost/storageReconciliation.ts',
      symbol: 'registerStorageReconciliation',
      fingerprint: 'da6c5ac52b4df8ea3674b0f3c367e1e367ccc43dc282edea6730a2cca21d68de',
    },
    ['cloudwatch:PutMetricData', 'import:@aws-sdk/client-cloudwatch']
  ),
  hostedOnly(
    'schedule:infra/apiProbeDetector.ts:apiProbeDetector',
    '73b143a8ecd2c4e9e46ccd92d4402e7cd3d4bc2da61c6268223ca49b75fc6095',
    'Queries the hosted server function CloudWatch log group; a portable deployment has none.',
    [
      'bedrock:*',
      'cloudwatch:DescribeAlarms',
      'cloudwatch:GetMetricData',
      'cloudwatch:ListMetrics',
      'cloudwatch:PutMetricData',
      'events:PutEvents',
      'lambda:InvokeFunction',
      'lambda:ListEventSourceMappings',
    ]
  ),
  hostedOnly(
    'schedule:infra/youngAccountSpendAlert.ts:youngAccountSpendAlert',
    'b52ac5fbb6b28e0058392f8a539220caa5d70423a746cde14e4c88a3e4d99751',
    'Hosted production abuse alert to Slack and hosted CloudWatch alarm threshold sync; not applicable to a portable deployment.',
    ['cloudwatch:DescribeAlarms', 'cloudwatch:PutMetricAlarm', 'import:@aws-sdk/client-cloudwatch', 'ssm:GetParameter']
  ),
  hostedOnly(
    'schedule:infra/cron.ts:spendMonitor',
    '3b989c391bca4eb3782efe5b0ea59931c747676e6e0ff30f0656bd64bafe54f1',
    'Hosted spend alerting to Slack; not applicable to a portable deployment.',
    ['ssm:GetParameter']
  ),
  hostedOnly(
    'schedule:infra/cron.ts:signupBaselineReport',
    'bad0931a93be57fed338130267667380012091a9d3026aed696e089f403d064d',
    'Hosted production analytics report; not applicable to a portable deployment.'
  ),
  hostedOnly(
    'schedule:infra/cron.ts:SreStaleDispatchCron',
    '3a7f7bba6baf648f221cf8fe9bea39a9dd82ae760ac896dd475a2bbc5d74d27b',
    'Hosted error triage and auto-fix dispatch; not applicable to a portable deployment.'
  ),
  gap('schedule:infra/cron.ts:personaExpirySweep', '660504c9f58adc207ce1633937688f1f86d24f3da29f0478e69c8bfcba6920be'),
  wired(
    'schedule:infra/cron.ts:signupIpRetention',
    'd0cd87dfcdbe251caaf12178961c434a55f6c885bafaf5a4fcdf78aacc5dff33',
    {
      source: 'apps/workers/src/selfhost/signupIpRetention.ts',
      symbol: 'registerSignupIpRetention',
      fingerprint: '969bed6cde6dafb23b320883c779caff4c30686bce073f671c27da06190f92a6',
    }
  ),
  // The sweep also deletes callable function data: the data bucket when hosted, the files bucket on self-host.
  wired(
    'schedule:infra/cron.ts:accountDeletionSweep',
    '18a752bc6029ff78241932b13edc0cd1fde29e633432aa0c6d71ade4149abb53',
    {
      source: 'apps/workers/src/selfhost/accountDeletionSweep.ts',
      symbol: 'registerAccountDeletionSweep',
      fingerprint: '066c963d8fc050105d384918d3f371392af41fbf65dcc1bc653ed65e72023146',
    },
    // Hosted-only overdue-deletion metric; the self-host runner passes emitMetrics: false.
    ['cloudwatch:PutMetricData', 'import:@aws-sdk/client-cloudwatch']
  ),
  wired(
    'schedule:infra/cron.ts:signupGrantHeldRelease',
    '50b6af38be0d594d8b2bfae8b35d907311eddf55fc50097e2933acddf2209eb2',
    {
      source: 'apps/workers/src/selfhost/signupGrantHeldRelease.ts',
      symbol: 'registerSignupGrantHeldRelease',
      fingerprint: 'd219f930b821a44c4a28c40e3ac31f890b387145fbdeb3176ea0cda1a5eb8bc2',
    }
  ),
  wired('schedule:infra/cron.ts:telemetryCleanup', 'b01a73a15b2f88281178fe4fe911e0548f4918287602965509e9c13e28594009', {
    source: 'apps/workers/src/selfhost/telemetryCleanup.ts',
    symbol: 'registerTelemetryCleanup',
    fingerprint: 'da6450a4a59ea6ac4f91f4b6adc5e7c54586164f920952bb76654f03b4b0e228',
  }),
  gap(
    'schedule:infra/cron.ts:abuseAssessmentSweep',
    '541d85319268d4fc8a8823eb374faa9011db82fc687c0fa3cd49897f1676a449',
    ['cloudwatch:PutMetricData']
  ),
  gap('schedule:infra/cron.ts:usagePatternSignals', '06215d67e61edc2279741508f73119e7ed0a31cd952775302b1a9c8ab154e5ce'),
  wired(
    'schedule:infra/cron.ts:briefScheduleReconcile',
    'dff0ecea465c14d73993d99300f4619cd7ea1ae879889a4a255e7e5d12b23275',
    {
      source: 'apps/workers/src/selfhost/briefScheduleReconcile.ts',
      symbol: 'registerBriefScheduleReconcile',
      fingerprint: 'b1f618f6a89c1a4d0923de630873242781fd0154b7cf94527d59daae981ea065',
    }
  ),
  wired(
    'schedule:infra/cron.ts:voiceHoldSweep',
    '31e7efcd657eb6f195f150ffe1dab71fba0d490360bd60d3eb489945f08d6740',
    {
      source: 'apps/workers/src/selfhost/voiceHoldSweep.ts',
      symbol: 'registerVoiceHoldSweep',
      fingerprint: '736ef108898650ecdd41332d5ae49e3c3be864687111b57dd122e431a0b54b5b',
    },
    ['cloudwatch:PutMetricData', 'import:@aws-sdk/client-cloudwatch']
  ),
  hostedOnly(
    'schedule:infra/cron.ts:weeklyUserActivityReport',
    '1fde1d506e7ccd6e5513a29036c6a21eeaddc3e21cb5491f6b6d08c45f015e7f',
    'Hosted production analytics report; not applicable to a portable deployment.'
  ),
  gap(
    'schedule:infra/securityAlerts.ts:SecurityAlertsSchedule',
    'df4fd893afbb5987cd14ee2ec6f740a742dae42cf862cced823eb806e8240f35',
    ['events:PutEvents']
  ),
  gap(
    'service:infra/chatCompletion.ts:ChatCompletion',
    'fe4b9f6253c229df7f698ee6ede181b1e19f16f2987902812a9890e031b1bab2',
    [
      'bedrock:*',
      'cloudwatch:PutMetricData',
      'events:PutEvents',
      'execute-api:ManageConnections',
      'lambda:InvokeFunction',
    ]
  ),
  gapBecause(
    'service:infra/renderWorker.ts:RenderWorker',
    '8124f256db0e247b5a93a158d86c19cc60efc5a7dc57fd52f36b561d532ca82b',
    'Hosted Fargate twin of the render worker; self-host runs the same image through the chart renderWorker Deployment or the render-worker compose profile (both opt-in).'
  ),
  gap('service:infra/searxng.ts:Searxng', 'fef5f4ce5e094d32525bb4a13828a34b67ba75a38ab72c70e526ba908c31f049'),
  gap(
    'service:infra/subscriberFanout.ts:subscriberFanoutV2',
    'f29c11fa648dba6ef9e277094defccd8058f3cdb3128b13520183f5cd49efde7'
  ),
  gap(
    'sesRule:infra/emailIngestion.ts:emailReceiptRule',
    '05b3592ffe98bceb32dc139bdfd95f5ecde2d2f3d5b1f8eca9b51e78c28c68dd'
  ),
  gap(
    'snsSubscription:infra/dlqAlarms.ts:DlqAlarmTopic',
    '5e2b51e155fca8780f1b5a2b76d04559750bb1aca7bbe0a8b14384fe97bf8ce3',
    [
      'cloudwatch:DescribeAlarms',
      'cloudwatch:GetInsightRuleReport',
      'lambda:ListEventSourceMappings',
      'ssm:GetParameter',
    ]
  ),
  gap(
    'snsSubscription:infra/dlqAlarms.ts:OobAlarmTopicEmailSubscription',
    '1acaca42bf00dd95fb6f71e1640ca6a077019a5c1c0fcc145c19fa30a8152e8f'
  ),
  gap(
    'snsSubscription:infra/serviceHealthAlarms.ts:ServiceHealthAlarmTopic',
    '236d9e12c4b910de67db48aac7c6cd3b3d208f78b378c167a33f48c9f90c63d0',
    ['ssm:GetParameter']
  ),
  gap(
    'snsSubscription:infra/waf.ts:WafAlarmSlackHandlerSubscription',
    'cc4e60428fac88be1d07e98d03a3c7db89cb6c48f8ee7d61df00a2a336817381',
    ['lambda:InvokeFunction', 'ssm:GetParameter']
  ),
  gap(
    'snsSubscription:infra/waf.ts:WafOobAlarmTopicEmailSub',
    '7ec141237e2361d750e23d941542e3370946c5f9a835bdc2f5ca6b0413256dc9',
    ['ssm:GetParameter']
  ),
];
