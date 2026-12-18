import { allSecrets } from './secrets';
import { websocketApi } from './websocket';
import { domain, router, routePrefix, isSharedRouterConsumer } from './router';
import { DEFAULT_LAMBDA_ENVIRONMENT } from './constants';
import { getAllowedOrigins } from './allowedOrigins';
import { BLOCK_ALL_PUBLIC_ACCESS, encryptBucketAtRest, scopeCloudfrontRead } from './bucketSecurity';
import { lambdaVpc } from './vpc';
import { eventBus } from './bus';
import { MAIL_BODY_PREFIX, mailBodyEnvironment, mailBodyPutPermission } from './mailBodyOffload';

// Bucket options:  Named buckets are named, and kept; otherwise, they're auto-deleted.
// Buckets in production and dev (staging) are retained on deletion for data safety,
//  while in other stages, they are set to auto-delete for resource cleanup.
const fabFileBucketName =
  process.env.FAB_FILES_BUCKET_NAME ||
  ($app.stage === 'production'
    ? `production-${$app.name}-buckets-fabfilesbucket`
    : $app.stage === 'dev'
      ? `dev-${$app.name}-buckets-fabfilesbucket`
      : undefined);

const generatedImagesBucketName =
  process.env.GENERATED_IMAGES_BUCKET_NAME ||
  ($app.stage === 'production'
    ? `production-${$app.name}-buckets-generatedimagesbucket`
    : $app.stage === 'dev'
      ? `dev-${$app.name}-buckets-generatedimagesbucket`
      : undefined);

const appFilesBucketName =
  process.env.APP_FILES_BUCKET_NAME ||
  ($app.stage === 'production'
    ? `production-${$app.name}-buckets-appfilesbucket`
    : $app.stage === 'dev'
      ? `dev-${$app.name}-buckets-appfilesbucket`
      : undefined);

const publishedArtifactsBucketName =
  process.env.PUBLISHED_ARTIFACTS_BUCKET_NAME ||
  ($app.stage === 'production'
    ? `production-${$app.name}-buckets-publishedartifactsbucket`
    : $app.stage === 'dev'
      ? `dev-${$app.name}-buckets-publishedartifactsbucket`
      : undefined);

// Bucket-wide rollback window for versioned buckets. Without it, on a versioned bucket
// every delete or overwrite keeps its bytes forever as a noncurrent version. The noncurrent and delete-marker
// actions only matter on a versioned bucket; the 1-day multipart abort applies on every stage.
// infra/__tests__/versionedBucketNoncurrentExpiry.test.ts requires it (or an equivalent) on every versioned bucket.
const expireNoncurrentVersionsRule = {
  id: 'expire-noncurrent-versions',
  status: 'Enabled',
  filter: {},
  noncurrentVersionExpiration: {
    noncurrentDays: 30,
  },
  expiration: {
    expiredObjectDeleteMarker: true,
  },
  abortIncompleteMultipartUpload: {
    daysAfterInitiation: 1,
  },
};

// Production's files, app files and generated images buckets were created versioned (SST v2) and
// staging (`dev`) mirrors them; ENABLE_BUCKET_VERSIONING still turns it on for any other stage.
const versionUserContentBuckets =
  $app.stage === 'production' || $app.stage === 'dev' || process.env.ENABLE_BUCKET_VERSIONING === 'true';

/**
 * ===============================
 * FabFileBucket
 */
const fabFileBucket = new sst.aws.Bucket(
  'fabFileBucket',
  {
    versioning: versionUserContentBuckets,
    transform: {
      publicAccessBlock: BLOCK_ALL_PUBLIC_ACCESS,
      bucket: fabFileBucketName
        ? (args, opts) => {
            args.bucket = fabFileBucketName;
            args.forceDestroy = undefined;
          }
        : undefined,
    },
  },
  {
    retainOnDelete: fabFileBucketName ? true : false,
  }
);
encryptBucketAtRest('fabFileBucket', fabFileBucket);

// Notebook exports (notebookExportService storeExportFile) and account data exports are never deleted
// by the app. 1 day is S3's minimum expiration; S3 rounds expiry up to the next UTC midnight, so an
// object can live up to ~48h. Noncurrent rule covers versioned stages.
const fabFileBucketLifecycle = new aws.s3.BucketLifecycleConfigurationV2('fabFileBucketLifecycle', {
  bucket: fabFileBucket.name,
  rules: [
    {
      id: 'expire-notebook-exports',
      status: 'Enabled',
      filter: {
        prefix: 'exports/',
      },
      expiration: {
        days: 1,
      },
      noncurrentVersionExpiration: {
        noncurrentDays: 1,
      },
      abortIncompleteMultipartUpload: {
        daysAfterInitiation: 1,
      },
    },
    {
      // Oversized generated audio handed back as a 1h signed URL (generatedAudioDelivery.ts);
      // nothing else deletes it. Prefix must stay in sync with GENERATED_AUDIO_OFFLOAD_PREFIX there.
      id: 'expire-generated-audio-offload',
      status: 'Enabled',
      filter: {
        prefix: 'generated-audio-offload/',
      },
      expiration: {
        days: 1,
      },
      noncurrentVersionExpiration: {
        noncurrentDays: 1,
      },
    },
    {
      // Pre-overwrite backups from a text AI edit (apply-edit.ts); nothing reads them back.
      // Prefix must stay in sync with TEXT_EDIT_BACKUP_PREFIX (packages/server-utils/src/utils/textEditBackupPrefix.ts).
      id: 'expire-text-edit-backups',
      status: 'Enabled',
      filter: {
        prefix: 'text-edit-backups/',
      },
      expiration: {
        days: 30,
      },
      noncurrentVersionExpiration: {
        noncurrentDays: 1,
      },
    },
    {
      // Large email attachments, reachable only through 7-day file links (emailAttachments.ts).
      // Prefix must stay in sync with SHARED_EMAIL_FILES_PREFIX there.
      id: 'expire-shared-email-files',
      status: 'Enabled',
      filter: {
        prefix: 'shared-email-files/',
      },
      expiration: {
        days: 30,
      },
      noncurrentVersionExpiration: {
        noncurrentDays: 1,
      },
    },
    {
      // Without this, on a versioned bucket every delete or overwrite under files/
      // (file delete, version trim, sweep:orphaned-storage) keeps its bytes forever as a noncurrent
      // version. 30 days is the rollback window for an overwritten or deleted object. A no-op on an
      // unversioned bucket; the prefixed rules above still apply their shorter noncurrent expiry.
      id: 'expire-noncurrent-versions',
      status: 'Enabled',
      filter: {},
      noncurrentVersionExpiration: {
        noncurrentDays: 30,
      },
      expiration: {
        expiredObjectDeleteMarker: true,
      },
    },
  ],
});

/**
 * ===============================
 * GeneratedImagesBucket
 * ===============================
 */
const generatedImagesBucket = new sst.aws.Bucket(
  'generatedImagesBucket',
  {
    versioning: versionUserContentBuckets,
    cors: {
      allowOrigins: getAllowedOrigins(domain, $app.stage),
      allowHeaders: ['*'],
      allowMethods: ['GET', 'PUT', 'POST'],
    },
    transform: {
      publicAccessBlock: BLOCK_ALL_PUBLIC_ACCESS,
      bucket: generatedImagesBucketName
        ? (args, opts) => {
            args.bucket = generatedImagesBucketName;
            args.forceDestroy = undefined;
          }
        : undefined,
    },
  },
  {
    retainOnDelete: generatedImagesBucketName ? true : false,
  }
);
encryptBucketAtRest('generatedImagesBucket', generatedImagesBucket);

const generatedImagesBucketLifecycle = new aws.s3.BucketLifecycleConfigurationV2('generatedImagesBucketLifecycle', {
  bucket: generatedImagesBucket.name,
  rules: [
    {
      // Render worker scratch (status.json + output.mp4); the store step copies the MP4 into Files within
      // the job's 30-min cap, so nothing reads it after. Prefix must stay in sync with STUDIO_RENDER_PREFIX
      // in b4m-core/common/src/studioComposition/render.ts.
      id: 'expire-studio-render-scratch',
      status: 'Enabled',
      filter: {
        prefix: 'studio-render/',
      },
      expiration: {
        days: 2,
      },
      noncurrentVersionExpiration: {
        noncurrentDays: 1,
      },
      abortIncompleteMultipartUpload: {
        daysAfterInitiation: 1,
      },
    },
    expireNoncurrentVersionsRule,
  ],
});

/**
 * ===============================
 * AppFilesBucket
 * ===============================
 */
const appFilesBucket = new sst.aws.Bucket(
  'appFilesBucket',
  {
    versioning: versionUserContentBuckets,
    cors: {
      allowOrigins: getAllowedOrigins(domain, $app.stage),
      allowHeaders: ['*'],
      allowMethods: ['GET', 'PUT', 'POST'],
    },
    access: 'cloudfront',
    transform: {
      publicAccessBlock: BLOCK_ALL_PUBLIC_ACCESS,
      policy: scopeCloudfrontRead,
      bucket: appFilesBucketName
        ? (args, opts) => {
            args.bucket = appFilesBucketName;
            args.forceDestroy = undefined;
          }
        : undefined,
    },
  },
  {
    retainOnDelete: appFilesBucketName ? true : false,
  }
);
encryptBucketAtRest('appFilesBucket', appFilesBucket);

// PARITY: these routeBucket prefixes are mirrored by resolveProxyTarget in
// packages/server-utils/src/utils/appFileProxy.ts (the dev local-proxy path) and by
// toCdnPath in apps/client/app/utils/s3.ts. If you add/remove/rewrite a prefix
// here, update both in lockstep. Generated media has no route: it is read only through signed URLs.
// Route publicly accessible directories through CloudFront
// Only these paths will be accessible via CloudFront URLs
if (router && !isSharedRouterConsumer) {
  // When using shared router, namespace routes by stage to prevent conflicts
  // routePrefix is imported from router.ts

  router.routeBucket(`${routePrefix}/proxied-images`, appFilesBucket, {
    rewrite: {
      regex: `^${routePrefix}/proxied-images/(.*)$`,
      to: '/proxied-images/$1',
    },
  });

  // Renamed from /admin/logos to avoid collision with the /admin SPA route (longest-prefix matching)
  router.routeBucket(`${routePrefix}/admin-logos`, appFilesBucket, {
    rewrite: {
      regex: `^${routePrefix}/admin-logos/(.*)$`,
      to: '/admin/logos/$1',
    },
  });

  router.routeBucket(`${routePrefix}/profile-photos`, appFilesBucket, {
    rewrite: {
      regex: `^${routePrefix}/profile-photos/(.*)$`,
      to: '/profile-photos/$1',
    },
  });

  // Images embedded in marketing emails. Never expired: sent mail keeps pointing at them.
  router.routeBucket(`${routePrefix}/email-assets`, appFilesBucket, {
    rewrite: {
      regex: `^${routePrefix}/email-assets/(.*)$`,
      to: '/email-assets/$1',
    },
  });

  // Use /org-files instead of /organizations to avoid collision with SPA routes
  // (/organizations/$id). The rewrite maps the CF URL path to the existing S3 key prefix.
  router.routeBucket(`${routePrefix}/org-files`, appFilesBucket, {
    rewrite: {
      regex: `^${routePrefix}/org-files/(.*)$`,
      to: '/organizations/$1',
    },
  });

  // Public settings config artifact (M2.5 — docs/perf/mobile-startup-latency.md).
  // S3 key: app-config/public-settings.json — written by the settings update handler
  // (publicSettingsArtifact.ts) and served unauthenticated so the client hydrates
  // startup config in ms. Per-object Cache-Control sets max-age/stale-while-revalidate.
  // Path /app-config does NOT collide with any Tanstack SPA route (verified).
  router.routeBucket(`${routePrefix}/app-config`, appFilesBucket, {
    rewrite: {
      regex: `^${routePrefix}/app-config/(.*)$`,
      to: '/app-config/$1',
    },
  });
}

const appFilesBucketNotification = appFilesBucket.notify({
  notifications: [
    {
      name: 'uploadComplete',
      function: {
        handler: 'apps/workers/src/s3/appFileUploadComplete.func',
        runtime: 'nodejs24.x',
        link: [...allSecrets, websocketApi],
        vpc: lambdaVpc,
        environment: {
          ...DEFAULT_LAMBDA_ENVIRONMENT,
        },
      },
      events: ['s3:ObjectCreated:*'],
    },
  ],
});

const historyImportBucket = new sst.aws.Bucket('historyImportBucket', {
  cors: {
    allowOrigins: getAllowedOrigins(domain, $app.stage),
    allowMethods: ['PUT'],
    allowHeaders: ['*'],
  },
  versioning: process.env.ENABLE_BUCKET_VERSIONING === 'true',
  transform: { publicAccessBlock: BLOCK_ALL_PUBLIC_ACCESS },
});
encryptBucketAtRest('historyImportBucket', historyImportBucket);

// Lifecycle policy to automatically delete old import files
const historyImportBucketLifecycle = new aws.s3.BucketLifecycleConfigurationV2('historyImportBucketLifecycle', {
  bucket: historyImportBucket.name,
  rules: [
    {
      id: 'auto-delete-old-imports',
      status: 'Enabled',
      expiration: {
        days: 7, // Delete files older than 7 days
      },
      abortIncompleteMultipartUpload: {
        daysAfterInitiation: 1, // Clean up failed uploads after 1 day
      },
    },
    expireNoncurrentVersionsRule,
  ],
});

// Auto-delete per-user cc-bridge download zips. Each click mints a unique
// zip (binary + ephemeral pair.json) uploaded under `cc-bridge-downloads/`.
// The pair token inside is 5-min-TTL so the zip is useless after that, but
// we keep zips around for 1 day so slow downloads still succeed.
const appFilesBucketLifecycle = new aws.s3.BucketLifecycleConfigurationV2('appFilesBucketLifecycle', {
  bucket: appFilesBucket.name,
  rules: [
    {
      id: 'expire-cc-bridge-downloads',
      status: 'Enabled',
      filter: {
        prefix: 'cc-bridge-downloads/',
      },
      expiration: {
        days: 1,
      },
      noncurrentVersionExpiration: {
        noncurrentDays: 1,
      },
      abortIncompleteMultipartUpload: {
        daysAfterInitiation: 1,
      },
    },
    {
      // Transient audio uploads for /api/ai/transcribe. The endpoint deletes
      // the object in a finally block, but this catches orphans (client crash
      // between presigned-POST and transcribe call).
      id: 'expire-transcribe-uploads',
      status: 'Enabled',
      filter: {
        prefix: 'transcribe-uploads/',
      },
      expiration: {
        days: 1,
      },
      noncurrentVersionExpiration: {
        noncurrentDays: 1,
      },
      abortIncompleteMultipartUpload: {
        daysAfterInitiation: 1,
      },
    },
    {
      // AWS Transcribe job outputs. speechService deletes its own transcript
      // immediately after reading; this is the backstop in case a Lambda
      // freeze or unexpected error path leaves the JSON behind. These files
      // contain the user's verbatim speech, so don't keep them around longer
      // than necessary.
      id: 'expire-transcripts',
      status: 'Enabled',
      filter: {
        prefix: 'transcripts/',
      },
      expiration: {
        days: 1,
      },
      noncurrentVersionExpiration: {
        noncurrentDays: 1,
      },
      abortIncompleteMultipartUpload: {
        daysAfterInitiation: 1,
      },
    },
    {
      // Mirrors the job pointer's own 14-day TTL: the object is unreachable once the pointer
      // is gone, and must not expire before it either, since lifecycle deletion lags by up to a day.
      id: 'expire-org-feedback-summaries',
      status: 'Enabled',
      filter: {
        prefix: 'org-feedback-summaries/',
      },
      expiration: {
        days: 14,
      },
      abortIncompleteMultipartUpload: {
        daysAfterInitiation: 1,
      },
    },
    {
      // Mail bodies too large for an email.send event (infra/mailBodyOffload.ts). Nothing deletes
      // them on send, so a retried or redriven event inside this window can still be delivered.
      id: 'expire-queued-mail',
      status: 'Enabled',
      filter: {
        prefix: MAIL_BODY_PREFIX,
      },
      expiration: {
        days: 1,
      },
      noncurrentVersionExpiration: {
        noncurrentDays: 1,
      },
      abortIncompleteMultipartUpload: {
        daysAfterInitiation: 1,
      },
    },
    expireNoncurrentVersionsRule,
  ],
});

// Create Lambda functions separately so they can be linked to other resources
const uploadCompleteFunction = new sst.aws.Function('HistoryUploadCompleteFunction', {
  handler: 'apps/workers/src/s3/historyUploadComplete.dispatch',
  runtime: 'nodejs24.x',
  link: [...allSecrets, historyImportBucket, websocketApi],
  vpc: lambdaVpc,
  timeout: '15 minutes', // Maximum Lambda timeout for large file processing
  memory: '3008 MB', // Increased memory for large file imports (up to 1GB)
  environment: {
    ...DEFAULT_LAMBDA_ENVIRONMENT,
  },
});

const notebookImportFunction = new sst.aws.Function('NotebookImportCompleteFunction', {
  handler: 'apps/workers/src/s3/notebookImportComplete.dispatch',
  runtime: 'nodejs24.x',
  // eventBus: a recorded moderation incident queues its reviewer alert as an email.send event.
  link: [
    ...allSecrets,
    fabFileBucket,
    appFilesBucket,
    generatedImagesBucket,
    historyImportBucket,
    websocketApi,
    eventBus,
  ],
  vpc: lambdaVpc,
  environment: {
    ...mailBodyEnvironment(appFilesBucket),
    ...DEFAULT_LAMBDA_ENVIRONMENT,
  },
  timeout: '5 minutes', // Longer timeout for large imports
  memory: '1024 MB', // More memory for processing
  // Imported knowledge files are moderated post-commit inside this handler; like every other
  // moderation-calling Lambda it needs Rekognition access, or the scan AccessDenies and the
  // file is released back to pending unservable.
  permissions: [
    { actions: ['rekognition:DetectModerationLabels'], resources: ['*'] },
    mailBodyPutPermission(appFilesBucket),
  ],
});

// Now use the created functions in bucket notifications
const historyImportBucketNotification = historyImportBucket.notify({
  notifications: [
    {
      name: 'uploadComplete',
      function: uploadCompleteFunction.arn,
      events: ['s3:ObjectCreated:*'],
      // This will handle OpenAI/Claude imports (without notebooks/ prefix)
      filterSuffix: '.zip',
    },
    {
      name: 'notebookImportCompleted',
      function: notebookImportFunction.arn,
      events: ['s3:ObjectCreated:*'],
      filterPrefix: 'notebooks/', // Only trigger for notebook imports
      filterSuffix: '.json', // Only process JSON files, not options files
    },
  ],
});

/**
 * ===============================
 * SlackExportBucket
 * ===============================
 * Temporary storage for async Slack channel exports
 * Files are auto-deleted after 7 days
 */
const slackExportBucket = new sst.aws.Bucket('slackExportBucket', {
  cors: {
    allowOrigins: getAllowedOrigins(domain, $app.stage),
    allowMethods: ['GET'],
    allowHeaders: ['*'],
  },
  versioning: false, // No versioning needed for temporary exports
  transform: { publicAccessBlock: BLOCK_ALL_PUBLIC_ACCESS },
});
encryptBucketAtRest('slackExportBucket', slackExportBucket);

// Lifecycle policy to automatically delete old export files
const slackExportBucketLifecycle = new aws.s3.BucketLifecycleConfigurationV2('slackExportBucketLifecycle', {
  bucket: slackExportBucket.name,
  rules: [
    {
      id: 'auto-delete-old-exports',
      status: 'Enabled',
      expiration: {
        days: 7, // Delete files older than 7 days
      },
      abortIncompleteMultipartUpload: {
        daysAfterInitiation: 1, // Clean up failed uploads after 1 day
      },
    },
  ],
});

/**
 * ===============================
 * PublishedArtifactsBucket
 * ===============================
 * Hosts published artifact bundles (HTML/CSS/JS/images). Deliberately NOT routed
 * through CloudFront: every view goes through the gated `/api/publish/serve`
 * handler so visibility is enforced on the HTML AND every asset. The bucket is
 * private — written via presigned PUT (CORS allows PUT from the app origin) and
 * read by the Lambda IAM role. Drafts auto-expire after 1 day.
 * Installed-app bundle files (`installed-apps/`) are not served as pages at all: the installed-app
 * bundle endpoint signs short-lived GET URLs that download them as attachments with a non-rendering
 * content type, for the desktop app to verify by hash and serve itself.
 */
const publishedArtifactsBucket = new sst.aws.Bucket(
  'publishedArtifactsBucket',
  {
    versioning: process.env.ENABLE_BUCKET_VERSIONING === 'true',
    cors: {
      allowOrigins: getAllowedOrigins(domain, $app.stage),
      allowHeaders: ['*'],
      allowMethods: ['GET', 'PUT', 'POST'],
    },
    transform: {
      publicAccessBlock: BLOCK_ALL_PUBLIC_ACCESS,
      bucket: publishedArtifactsBucketName
        ? (args, opts) => {
            args.bucket = publishedArtifactsBucketName;
            args.forceDestroy = undefined;
          }
        : undefined,
    },
  },
  {
    retainOnDelete: publishedArtifactsBucketName ? true : false,
  }
);
encryptBucketAtRest('publishedArtifactsBucket', publishedArtifactsBucket);

// Expire stalled drafts (uploaded but never finalized) after 1 day.
const publishedArtifactsBucketLifecycle = new aws.s3.BucketLifecycleConfigurationV2(
  'publishedArtifactsBucketLifecycle',
  {
    bucket: publishedArtifactsBucket.name,
    rules: [
      {
        id: 'expire-drafts',
        status: 'Enabled',
        filter: { prefix: 'drafts/' },
        expiration: { days: 1 },
        noncurrentVersionExpiration: { noncurrentDays: 1 },
        abortIncompleteMultipartUpload: { daysAfterInitiation: 1 },
      },
      expireNoncurrentVersionsRule,
    ],
  }
);

/**
 * ===============================
 * QaArtifactsBucket
 * ===============================
 * Failure media (screenshots, videos, traces) and HTML reports for the admin
 * /status page. Private and unversioned. CI writes through size-bound presigned
 * PUTs from GitHub runners (server-to-server, so no CORS); admins read through
 * presigned GETs and the /api/admin/qa/report proxy. Everything expires after 30
 * days; run metadata in Mongo is kept. Keep in sync with QA_MEDIA_RETENTION_DAYS
 * in b4m-core/common/src/schemas/qa.ts.
 */
const qaArtifactsBucket = new sst.aws.Bucket('qaArtifactsBucket', {
  transform: { publicAccessBlock: BLOCK_ALL_PUBLIC_ACCESS },
});
encryptBucketAtRest('qaArtifactsBucket', qaArtifactsBucket);

const qaArtifactsBucketLifecycle = new aws.s3.BucketLifecycleConfigurationV2('qaArtifactsBucketLifecycle', {
  bucket: qaArtifactsBucket.name,
  rules: [
    {
      id: 'expire-qa-artifacts',
      status: 'Enabled',
      filter: { prefix: '' },
      expiration: { days: 30 },
      abortIncompleteMultipartUpload: { daysAfterInitiation: 1 },
    },
  ],
});

export {
  fabFileBucket,
  fabFileBucketLifecycle,
  generatedImagesBucket,
  generatedImagesBucketLifecycle,
  appFilesBucket,
  publishedArtifactsBucket,
  publishedArtifactsBucketLifecycle,
  qaArtifactsBucket,
  qaArtifactsBucketLifecycle,
  historyImportBucket,
  appFilesBucketNotification,
  historyImportBucketNotification,
  historyImportBucketLifecycle,
  appFilesBucketLifecycle,
  uploadCompleteFunction,
  notebookImportFunction,
  slackExportBucket,
  slackExportBucketLifecycle,
};
