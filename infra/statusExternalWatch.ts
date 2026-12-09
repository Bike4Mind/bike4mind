import { DEFAULT_LAMBDA_ENVIRONMENT } from './constants';
import { appUrlForLambdaEnv } from './router';
import { statusExternalWatchRegion, statusSnapshotAccess } from './statusSnapshotAccess';

/** The watcher only means something if an app-region outage cannot take it down too. */
export function assertExternalWatchRegion(watchRegion: string, appRegion: string): void {
  if (watchRegion === appRegion) {
    throw new Error(`STATUS_EXTERNAL_WATCH_REGION must differ from the app region (${appRegion})`);
  }
}

/**
 * Off-app reachability check for the status page: no VPC, database or secrets, in its own region.
 * Its DLQ lives in that region too, so it is not in infra/dlqAlarms.ts (alarm actions need a
 * same-region topic); statusPageExternalCheckStale in infra/statusPageAlarms.ts covers failing runs instead: the
 * tick reports a stale age whenever the file is old, missing or unreadable. Only the function side has a DLQ: the
 * rule-target DLQ helper (infra/eventBusDeadLetter.ts) makes app-region policies, and a cron event carries nothing
 * to replay, so the stale alarm also covers an event EventBridge could not deliver.
 */
function createStatusExternalWatch(bucket: string, snapshotRegion: string, watchRegion: string) {
  // The provider consumes the checked region, so the assertion sits on the path to every resource below.
  const checkedRegion = aws.getRegionOutput().name.apply(appRegion => {
    assertExternalWatchRegion(watchRegion, appRegion);
    return watchRegion as aws.Region;
  });
  const provider = new aws.Provider('statusExternalWatch', { region: checkedRegion });

  const queue = new sst.aws.Queue(
    'statusExternalWatchDLQ',
    { transform: { queue: { messageRetentionSeconds: 1209600 } } },
    { provider }
  );
  const partition = aws.getPartitionOutput().partition;
  // Must stay in sync with EXTERNAL_KEY in packages/server-utils/src/status/externalWatch.ts.
  const externalFile = $interpolate`arn:${partition}:s3:::${bucket}/data/v1/external.json`;

  const cron = new sst.aws.Cron(
    'statusExternalWatch',
    {
      schedule: 'rate(1 minute)',
      enabled: process.env.STATUS_PAGE_ENABLED === 'true',
      function: {
        handler: 'apps/workers/src/cron/statusExternalWatch.handler',
        runtime: 'nodejs24.x',
        timeout: '45 seconds',
        memory: '128 MB',
        retries: 0,
        permissions: [
          { actions: ['sqs:SendMessage'], resources: [queue.arn] },
          { actions: ['s3:GetObject', 's3:PutObject'], resources: [externalFile] },
          // The watcher lists this one prefix to tell a missing file from a broken grant (createS3ExternalStore).
          {
            actions: ['s3:ListBucket'],
            resources: [$interpolate`arn:${partition}:s3:::${bucket}`],
            conditions: [{ test: 'StringEquals', variable: 's3:prefix', values: ['data/v1/external.json'] }],
          },
        ],
        environment: {
          ...DEFAULT_LAMBDA_ENVIRONMENT,
          APP_URL: appUrlForLambdaEnv(),
          STATUS_SNAPSHOT_BUCKET: bucket,
          STATUS_SNAPSHOT_REGION: snapshotRegion,
        },
        logging: { retention: '1 week' },
        // A check older than its minute is worthless: it goes to the DLQ instead of running late.
        transform: {
          function: { deadLetterConfig: { targetArn: queue.arn } },
          eventInvokeConfig: { maximumEventAgeInSeconds: 60 },
        },
      },
    },
    { provider }
  );
  return { cron, queue };
}

const { STATUS_SNAPSHOT_BUCKET: snapshotBucket, STATUS_SNAPSHOT_REGION: snapshotRegion } =
  statusSnapshotAccess.environment;

/** Only where statusSnapshotAccess has validated a full status site setup and a watch region is set. */
export const statusExternalWatch =
  snapshotBucket && snapshotRegion && statusExternalWatchRegion
    ? createStatusExternalWatch(snapshotBucket, snapshotRegion, statusExternalWatchRegion)
    : undefined;
