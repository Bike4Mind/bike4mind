/* Auto-derived from the tree via scoped `Resource.*` access analysis.
   Regenerate after product-code extraction - some entries are transient (see TRANSIENT tags). */
import type { Manifest } from './index';

export const DEFAULT_MANIFEST = {
  // --- secret ---
  // Integration secrets are optional: unset disables that integration. Only the
  // core boot secrets (JWT/session/encryption/Mongo) are hard-required.
  ANTHROPIC_ADMIN_API_KEY: { kind: 'secret', optional: true },
  ANTHROPIC_API_KEY: { kind: 'secret', optional: true },
  // APNs push delivery for first-party native clients; any one unset disables push.
  APNS_KEY: { kind: 'secret', optional: true },
  APNS_KEY_ID: { kind: 'secret', optional: true },
  APNS_TEAM_ID: { kind: 'secret', optional: true },
  APNS_TOPIC: { kind: 'secret', optional: true },
  // FCM (Android push) service account JSON; unset disables Android push.
  FCM_SERVICE_ACCOUNT: { kind: 'secret', optional: true },
  B4M_ANALYTICS_ENABLED: { kind: 'secret', optional: true },
  // Shared-secret bearer for the frontend -> ChatCompletion /process dispatch. Required:
  // chat dispatch fails closed (401) without it. Distinct from SECRET_ENCRYPTION_KEY.
  CHAT_COMPLETION_INTERNAL_SECRET: { kind: 'secret' },
  DEEPSEEK_API_KEY: { kind: 'secret', optional: true },
  E2E_CLEANUP_SECRET: { kind: 'secret', optional: true },
  EMERGENCY_LOGIN_ENABLED: { kind: 'secret', optional: true },
  GEMINI_API_KEY: { kind: 'secret', optional: true },
  APPLE_CLIENT_ID: { kind: 'secret', optional: true },
  APPLE_KEY_ID: { kind: 'secret', optional: true },
  APPLE_PRIVATE_KEY: { kind: 'secret', optional: true },
  APPLE_TEAM_ID: { kind: 'secret', optional: true },
  GITHUB_CLIENT_ID: { kind: 'secret', optional: true },
  GITHUB_CLIENT_SECRET: { kind: 'secret', optional: true },
  GITHUB_LAKE_APP_CLIENT_ID: { kind: 'secret', optional: true },
  GITHUB_LAKE_APP_CLIENT_SECRET: { kind: 'secret', optional: true },
  GITHUB_LAKE_APP_ID: { kind: 'secret', optional: true },
  GITHUB_LAKE_APP_PRIVATE_KEY: { kind: 'secret', optional: true },
  GITHUB_LAKE_APP_SLUG: { kind: 'secret', optional: true },
  GITHUB_LAKE_APP_WEBHOOK_SECRET: { kind: 'secret', optional: true },
  GITHUB_ZAP_REF: { kind: 'secret', optional: true },
  GOOGLE_CLIENT_ID: { kind: 'secret', optional: true },
  GOOGLE_CLIENT_SECRET: { kind: 'secret', optional: true },
  HMAC_SIGNING_SECRET: { kind: 'secret', optional: true },
  HMAC_SIGNING_SECRET_PREVIOUS: { kind: 'secret', optional: true },
  JWT_SECRET: { kind: 'secret' },
  MAIL_FROM: { kind: 'secret', optional: true },
  MAIL_HOST: { kind: 'secret', optional: true },
  MAIL_PASSWORD: { kind: 'secret', optional: true },
  MAIL_PORT: { kind: 'secret', optional: true },
  MAIL_USERNAME: { kind: 'secret', optional: true },
  MONGODB_URI: { kind: 'secret' },
  MOONSHOT_API_KEY: { kind: 'secret', optional: true },
  OAUTH_RSA_PRIVATE_KEY: { kind: 'secret', optional: true },
  OKTA_AUDIENCE: { kind: 'secret', optional: true },
  OKTA_CLIENT_ID: { kind: 'secret', optional: true },
  OKTA_CLIENT_SECRET: { kind: 'secret', optional: true },
  OKTA_USE_ORG_AUTH_SERVER: { kind: 'secret', optional: true },
  OPENAI_ADMIN_API_KEY: { kind: 'secret', optional: true },
  OPENAI_API_KEY: { kind: 'secret', optional: true },
  OVERWATCH_INGEST_ENABLED: { kind: 'secret', optional: true }, // transient: removed after product extraction
  OVERWATCH_INGEST_KEY: { kind: 'secret', optional: true }, // transient: removed after product extraction
  OVERWATCH_INGEST_URL: { kind: 'secret', optional: true }, // transient: removed after product extraction
  OVERWATCH_PRODUCT_INGEST_KEYS: { kind: 'secret', optional: true }, // transient: removed after product extraction
  OVERWATCH_PSEUDONYM_SALT: { kind: 'secret', optional: true }, // transient: removed after product extraction
  QA_ALARM_SLACK_WEBHOOKS: { kind: 'secret', optional: true },
  RATE_LIMIT_INGEST_TOKEN: { kind: 'secret', optional: true },
  RELAY_TICKET_SIGNING_KEY: { kind: 'secret', optional: true },
  SECOPS_ATTACK_SIMULATION_INGEST_TOKEN: { kind: 'secret', optional: true },
  SECOPS_PROWLER_INGEST_TOKEN: { kind: 'secret', optional: true },
  SECOPS_ZAP_DISPATCH_TOKEN: { kind: 'secret', optional: true },
  SECOPS_ZAP_INGEST_TOKEN: { kind: 'secret', optional: true },
  SECRET_ENCRYPTION_KEY: { kind: 'secret' },
  // Optional here so dev/local/self-host can run keyless; the key provider refuses to MINT a DEK on
  // a deployed stage without it (packages/server-utils/src/memory/factCipher.ts).
  MEMORY_KEY_SECRET: { kind: 'secret', optional: true },
  MEMORY_KEY_SECRET_PREVIOUS: { kind: 'secret', optional: true },
  SECRET_ENCRYPTION_KEY_PREVIOUS: { kind: 'secret', optional: true },
  SESSION_SECRET: { kind: 'secret' },
  SLACK_ALARMS_WEBHOOK_URL: { kind: 'secret', optional: true },
  SLACK_COST_ALARMS_WEBHOOK_URL: { kind: 'secret', optional: true },
  SLACK_ERROR_REPORTING_WEBHOOK_URL: { kind: 'secret', optional: true },
  SLACK_WEBHOOK_URL: { kind: 'secret', optional: true },
  SLACK_FEEDBACK_DESTINATIONS: { kind: 'secret', optional: true },
  // Atlas service account for the status page database view; unset hides the Atlas section.
  STATUS_ATLAS_CLIENT_ID: { kind: 'secret', optional: true },
  STATUS_ATLAS_CLIENT_SECRET: { kind: 'secret', optional: true },
  STATUS_ATLAS_PROJECT_ID: { kind: 'secret', optional: true },
  STRIPE_PUBLISHABLE_KEY: { kind: 'secret', optional: true },
  STRIPE_SECRET_KEY: { kind: 'secret', optional: true },
  STRIPE_WEBHOOK_SECRET: { kind: 'secret', optional: true },
  SUPPORT_EMAIL: { kind: 'secret', optional: true },
  TURNSTILE_SECRET_KEY: { kind: 'secret', optional: true },
  XAI_API_KEY: { kind: 'secret', optional: true },
  // --- bucket ---
  appFilesBucket: { kind: 'bucket' },
  emailIngestionBucket: { kind: 'bucket' },
  fabFileBucket: { kind: 'bucket' },
  generatedImagesBucket: { kind: 'bucket' },
  historyImportBucket: { kind: 'bucket' },
  publishedArtifactsBucket: { kind: 'bucket' },
  // Optional: only the admin /status page reads it, and a self-host install need not run QA ingest.
  qaArtifactsBucket: { kind: 'bucket', optional: true },
  slackExportBucket: { kind: 'bucket' },
  // --- queue ---
  agentContinuationQueue: { kind: 'queue' },
  agentProactiveMessageQueue: { kind: 'queue' },
  // Optional for the same reason as the taxonomy queue: the start-a-run route checks for the URL
  // and refuses with an actionable message, so a self-host install without it degrades cleanly
  // rather than queueing a run nothing will ever execute.
  dataLakeResearchQueue: { kind: 'queue', optional: true },
  dataLakeTaxonomyQueue: { kind: 'queue', optional: true },
  deepAgentWakeQueue: { kind: 'queue' },
  // Read by the drive-sync route, the resync poll cron and the ingest handler's own redrive.
  // drive-sync takes the GLOBALLY unique driveFolderId claim before it enqueues, so an
  // unregistered key here left a folder reading "Connected" that could never sync, with the
  // claim released only by hand. Not optional: the self-host worker consumes it
  // (apps/workers/src/selfhost/main.ts), and the route has no degrade path - it throws AFTER
  // taking a global, cross-org claim, unlike webhookDeliveryQueue's sites (see manifestCoverage.repo.test.ts).
  driveLakeIngestQueue: { kind: 'queue' },
  // Read by the Drive disconnect route (via sourceQueueUrls) and by its consumer's own slice
  // re-enqueue. Optional so an install that upgraded without the env var keeps the worker up; the
  // route then rolls the disconnect back and fails instead of accepting work nothing consumes.
  driveDisconnectPurgeQueue: { kind: 'queue', optional: true },
  // Read by the connect callback, the re-sync route and the ingest handler's own re-enqueues. Not optional: the
  // connect path reads it after the binding row is written, the same hazard as driveLakeIngestQueue above.
  githubLakeIngestQueue: { kind: 'queue' },
  // Read by the App's webhook (webhooks/github/lake.ts) only after it verifies the signature and
  // resolves affected connections - no row is written first - and by a connection release that hands
  // off a failed uninstall. Both GitHub lake queues are drained by the self-host worker
  // (apps/workers/src/selfhost/main.ts).
  githubLakeRevokeQueue: { kind: 'queue' },
  emailAnalysisQueue: { kind: 'queue', optional: true },
  emailBatchQueue: { kind: 'queue' },
  emailIngestionQueue: { kind: 'queue' },
  emailJobQueue: { kind: 'queue' },
  fabFileChunkQueue: { kind: 'queue' },
  fabFileVectorizeQueue: { kind: 'queue' },
  // Optional like the image queues below: delivers completion callbacks for their jobs, so an
  // install without it just skips callback delivery instead of losing image/video generation.
  generationCallbackQueue: { kind: 'queue', optional: true },
  // Read by every video job enqueue and by the job handler's own re-enqueues; required because a video
  // job accepted with nothing consuming it would hold credits until the sweeper fails it.
  generationJobQueue: { kind: 'queue' },
  // Optional so an install that upgraded without adding the new env vars still boots the
  // worker (it warns and skips the consumer) instead of taking every other queue down with it.
  imageEditQueue: { kind: 'queue', optional: true },
  imageGenerationQueue: { kind: 'queue', optional: true },
  // Reached from the data-lake batch finalize path and from lakeMemoryExtraction. Both enqueue
  // sites sit inside a try/catch, so an unregistered key degraded to a logged error and a
  // feature that silently did nothing.
  //
  // `optional` like its feature-gated siblings above, and for the same reason: it sits behind an
  // off-by-default admin flag, so a basic install never sets it. That also keeps the diagnostic
  // an operator needs - with no URL configured the enqueue still fails into those catches and
  // says so, rather than accepting a message into a queue nothing is consuming yet.
  lakeMemoryQueue: { kind: 'queue', optional: true },
  riskEvidenceQueue: { kind: 'queue', optional: true },
  // Reached from POST /api/data-lakes/:id/inconsistencies?detector=model. `optional` for the same
  // reason as lakeMemoryQueue above: it sits behind an off-by-default admin flag
  // (`EnableLakeModelInconsistencyDetection`), so a basic install never sets it, and with no URL
  // configured the route refuses the run outright rather than accepting work nothing will consume.
  lakeInconsistencyModelQueue: { kind: 'queue', optional: true },
  notebookCurationQueue: { kind: 'queue', optional: true },
  questExportQueue: { kind: 'queue', optional: true },
  accountDataExportQueue: { kind: 'queue', optional: true },
  accountErasureQueue: { kind: 'queue', optional: true },
  dataLakeCleanupQueue: { kind: 'queue', optional: true },
  // Asynchronous function calls; the invoke route refuses mode async on self-host before anything is queued.
  callableFunctionCallQueue: { kind: 'queue', optional: true },
  // Leftovers of a notebook or message delete's media purge; with no URL they are logged and dropped.
  generatedMediaPurgeQueue: { kind: 'queue', optional: true },
  // Studio render jobs; drained by the optional render-worker compose profile (apps/workers/src/render/main.ts).
  // With no URL the render submit step throws instead of queueing work nothing consumes.
  renderJobQueue: { kind: 'queue', optional: true },
  researchEngineQueue: { kind: 'queue' },
  // Queue name -> URL map read by getSourceQueueUrl (dlqRegistry). Hosted links this as a
  // Linkable to the frontend Lambda instead of the individual queues; the shim computes it
  // from the same per-queue env vars so enqueue sites resolve identically in self-host.
  sourceQueueUrls: { kind: 'queueUrls' },
  sreFixQueue: { kind: 'queue' },
  // --- function ---
  AgentExecutor: { kind: 'function' },
  AppEventBus: { kind: 'function' },
  HistoryUploadCompleteFunction: { kind: 'function' },
  ImageProcessor: { kind: 'function' },
  NotebookImportCompleteFunction: { kind: 'function' },
  mcpHandler: { kind: 'function', optional: true },
  // --- service ---
  // Always-on chatCompletion HTTP service the frontend dispatches quests to
  // (`${CHAT_COMPLETION}/process`). Required: chat is broken without it.
  ChatCompletion: { kind: 'service' },
  // --- websocket ---
  websocket: { kind: 'websocket' },
  // --- record ---
  lambdaFunctionNames: { kind: 'record', optional: true },
  // Hosted-only JSON lists (infra/previewSleep.ts, infra/statusOpsSignals.ts); unset on self-host.
  previewSleepTargets: { kind: 'record', optional: true },
  statusEcsServices: { kind: 'record', optional: true },
} as const satisfies Manifest;
