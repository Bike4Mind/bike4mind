import { runsScheduledJobs, DEFAULT_LAMBDA_ENVIRONMENT } from './constants';
import { createEventBusDeadLetter } from './eventBusDeadLetter';
import { allSecrets } from './secrets';
import { lambdaVpc } from './vpc';

const dataRetentionEnforcementDlq = runsScheduledJobs
  ? new sst.aws.Queue('dataRetentionEnforcementDlq', { transform: { queue: { messageRetentionSeconds: 1209600 } } })
  : undefined;
export const dataRetentionEnforcementDeadLetter = dataRetentionEnforcementDlq
  ? createEventBusDeadLetter('DataRetentionEnforcement', dataRetentionEnforcementDlq)
  : undefined;

// Reconciliation, not triggering: it re-derives from the registry which retained records have outlived
// their period, and the admin mode setting (shadow by default) decides whether it writes.
const cron =
  runsScheduledJobs && dataRetentionEnforcementDeadLetter
    ? new sst.aws.Cron('dataRetentionEnforcement', {
        schedule: 'cron(30 6 * * ? *)', // Daily at 06:30 UTC, after the account deletion sweep
        function: {
          vpc: lambdaVpc,
          handler: 'apps/workers/src/cron/dataRetentionEnforcement.handler',
          runtime: 'nodejs24.x',
          timeout: '10 minutes',
          retries: 0,
          logging: { retention: '1 month' },
          link: [...allSecrets],
          environment: DEFAULT_LAMBDA_ENVIRONMENT,
          permissions: [
            dataRetentionEnforcementDeadLetter.sendPermission,
            { actions: ['cloudwatch:PutMetricData'], resources: ['*'] },
          ],
          transform: dataRetentionEnforcementDeadLetter.functionTarget,
        },
        transform: { target: { ...dataRetentionEnforcementDeadLetter.ruleTarget.target, input: undefined } },
      })
    : undefined;
if (cron && dataRetentionEnforcementDeadLetter) dataRetentionEnforcementDeadLetter.allowRules([$util.output(cron)]);
