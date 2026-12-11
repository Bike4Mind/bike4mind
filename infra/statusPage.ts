import { DEFAULT_LAMBDA_ENVIRONMENT, runsScheduledJobs } from './constants';
import { allSecrets } from './secrets';
import { lambdaVpc } from './vpc';
import { createEventBusDeadLetter } from './eventBusDeadLetter';
import { chatCompletion } from './chatCompletion';
import { appUrlForLambdaEnv } from './router';
import { statusSnapshotAccess } from './statusSnapshotAccess';
import { statusProbeAccess } from './statusProbeAccess';

export const statusTickDLQ = runsScheduledJobs
  ? new sst.aws.Queue('statusTickDLQ', {
      transform: { queue: { messageRetentionSeconds: 1209600 } },
    })
  : undefined;

if (statusTickDLQ) {
  const deadLetter = createEventBusDeadLetter('statusTickDLQ', statusTickDLQ);
  const cron = new sst.aws.Cron('statusTick', {
    schedule: 'rate(1 minute)',
    enabled: process.env.STATUS_PAGE_ENABLED === 'true',
    function: {
      vpc: lambdaVpc,
      handler: 'apps/workers/src/cron/statusTick.handler',
      runtime: 'nodejs24.x',
      timeout: '50 seconds',
      memory: '512 MB',
      retries: 0,
      concurrency: { reserved: 2 },
      link: [...allSecrets, chatCompletion],
      permissions: [
        deadLetter.sendPermission,
        ...statusSnapshotAccess.tick,
        ...statusProbeAccess.probeReads,
        ...statusProbeAccess.productTokenReads,
      ],
      environment: {
        ...DEFAULT_LAMBDA_ENVIRONMENT,
        APP_URL: appUrlForLambdaEnv(),
        // Each site row exists only when its address and marker are both set.
        DOCS_URL: process.env.DOCS_URL || '',
        STATUS_WEBSITE_MARKER: process.env.STATUS_WEBSITE_MARKER || '',
        STATUS_DOCS_MARKER: process.env.STATUS_DOCS_MARKER || '',
        ...statusSnapshotAccess.environment,
        ...statusProbeAccess.environment,
      },
      logging: { retention: '1 week' },
      // A tick older than its minute is stale: it goes to the DLQ instead of running late.
      transform: { ...deadLetter.functionTarget, eventInvokeConfig: { maximumEventAgeInSeconds: 60 } },
    },
    transform: { target: { ...deadLetter.ruleTarget.target, input: undefined } },
  });
  deadLetter.allowRules([$util.output(cron)]);
}
