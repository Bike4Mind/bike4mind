import { STATUS_PAGE_NAMESPACE, STATUS_SITE_STAGES } from '@bike4mind/infra';

type DeployEnv = Record<string, string | undefined>;

const BUCKET_AND_REGION_KEYS = ['STATUS_SNAPSHOT_BUCKET', 'STATUS_PRIVATE_BUCKET', 'STATUS_SNAPSHOT_REGION'] as const;
// Optional: unset leaves the off-app watcher and its stale alarm off, so a site deploys before the region is chosen.
const SITE_ONLY_KEYS = [...BUCKET_AND_REGION_KEYS, 'STATUS_EXTERNAL_WATCH_REGION'] as const;

// Read one by one so the deploy contract check sees each name.
const deployEnv: DeployEnv = {
  STATUS_PAGE_URL: process.env.STATUS_PAGE_URL,
  STATUS_SNAPSHOT_BUCKET: process.env.STATUS_SNAPSHOT_BUCKET,
  STATUS_PRIVATE_BUCKET: process.env.STATUS_PRIVATE_BUCKET,
  STATUS_SNAPSHOT_REGION: process.env.STATUS_SNAPSHOT_REGION,
  STATUS_EXTERNAL_WATCH_REGION: process.env.STATUS_EXTERNAL_WATCH_REGION,
};

/** The app treats any other shape as no status site, which would leave alarms on for a site it does not use. */
function isBareHttpsOrigin(value: string): boolean {
  try {
    const url = new URL(value);
    const bare = url.pathname === '/' && !url.search && !url.hash && !url.username && !url.password;
    return url.protocol === 'https:' && bare;
  } catch {
    return false;
  }
}

/** Fails the deploy on a status-site setup that would point a stage at another stage's site or buckets. */
export function assertStatusSiteEnv(env: DeployEnv = deployEnv, stage: string = $app.stage): void {
  const url = env.STATUS_PAGE_URL?.trim();
  const set = SITE_ONLY_KEYS.filter(key => env[key]?.trim());
  if (!url) {
    if (set.length > 0) {
      throw new Error(
        `${set.join(', ')} require STATUS_PAGE_URL: the status site inputs are set together or not at all`
      );
    }
    return;
  }
  if (!isBareHttpsOrigin(url)) {
    throw new Error('STATUS_PAGE_URL must be a bare https origin, with no path, query or credentials');
  }
  const missing = BUCKET_AND_REGION_KEYS.filter(key => !env[key]?.trim());
  if (missing.length > 0) {
    throw new Error(`STATUS_PAGE_URL requires ${missing.join(', ')}`);
  }
  if (!STATUS_SITE_STAGES.includes(stage)) {
    throw new Error(`STATUS_PAGE_URL is set on stage ${stage}, which is not one of: ${STATUS_SITE_STAGES.join(', ')}`);
  }
}

assertStatusSiteEnv();

/**
 * Empty when no status site is configured, so the tick then runs with its database publisher only. The tick reads
 * STATUS_EXTERNAL_WATCH_REGION only as "a watcher is deployed" (externalCheckReader in server-utils environment.ts).
 */
const environment: Record<string, string> = {};
for (const [key, raw] of Object.entries(deployEnv)) {
  const value = raw?.trim();
  if (value) environment[key] = value;
}

/** Where infra/statusExternalWatch.ts runs the off-app check; unset means no watcher. */
export const statusExternalWatchRegion = deployEnv.STATUS_EXTERNAL_WATCH_REGION?.trim() || undefined;

/** The API and browser must agree with the tick about which status site owns this stage. */
export const statusSiteWebEnvironment = {
  STATUS_PAGE_URL: environment.STATUS_PAGE_URL ?? '',
  NEXT_PUBLIC_STATUS_PAGE_URL: environment.STATUS_PAGE_URL ?? '',
};

export const statusSnapshotAccess = {
  environment,
  tick: [
    {
      actions: ['cloudwatch:PutMetricData'],
      resources: ['*'],
      conditions: [{ test: 'StringEquals', variable: 'cloudwatch:namespace', values: [STATUS_PAGE_NAMESPACE] }],
    },
    ...(environment.STATUS_SNAPSHOT_BUCKET
      ? [
          {
            actions: ['s3:PutObject', 's3:DeleteObject'],
            resources: [
              $interpolate`arn:${aws.getPartitionOutput().partition}:s3:::${environment.STATUS_SNAPSHOT_BUCKET}/data/v1/*`,
            ],
          },
          // The data/v1 and breakglass/journal key literals below must stay in sync with the constants in
          // packages/server-utils/src/status/breakglass/entryHash.ts.
          // breakglass.json is written only by operators (infra/statusBreakGlassOperators.ts); the tick reads it.
          {
            effect: 'deny' as const,
            actions: ['s3:PutObject', 's3:DeleteObject'],
            resources: [
              $interpolate`arn:${aws.getPartitionOutput().partition}:s3:::${environment.STATUS_SNAPSHOT_BUCKET}/data/v1/breakglass.json`,
            ],
          },
          // external.json is written only by the off-app watcher (infra/statusExternalWatch.ts, key EXTERNAL_KEY
          // in packages/server-utils/src/status/externalWatch.ts); the tick reads it.
          {
            effect: 'deny' as const,
            actions: ['s3:PutObject', 's3:DeleteObject'],
            resources: [
              $interpolate`arn:${aws.getPartitionOutput().partition}:s3:::${environment.STATUS_SNAPSHOT_BUCKET}/data/v1/external.json`,
            ],
          },
          // summary.json is the clamp input reconcile shares with the CLI and the page.
          {
            actions: ['s3:GetObject'],
            resources: [
              $interpolate`arn:${aws.getPartitionOutput().partition}:s3:::${environment.STATUS_SNAPSHOT_BUCKET}/data/v1/breakglass.json`,
              $interpolate`arn:${aws.getPartitionOutput().partition}:s3:::${environment.STATUS_SNAPSHOT_BUCKET}/data/v1/summary.json`,
              $interpolate`arn:${aws.getPartitionOutput().partition}:s3:::${environment.STATUS_SNAPSHOT_BUCKET}/data/v1/external.json`,
            ],
          },
        ]
      : []),
    ...(environment.STATUS_PRIVATE_BUCKET
      ? [
          {
            actions: ['s3:ListBucket'],
            resources: [
              $interpolate`arn:${aws.getPartitionOutput().partition}:s3:::${environment.STATUS_PRIVATE_BUCKET}`,
            ],
            conditions: [{ test: 'StringLike', variable: 's3:prefix', values: ['breakglass/journal/*'] }],
          },
          {
            actions: ['s3:GetObject'],
            resources: [
              $interpolate`arn:${aws.getPartitionOutput().partition}:s3:::${environment.STATUS_PRIVATE_BUCKET}/breakglass/journal/*`,
            ],
          },
        ]
      : []),
  ],
};
