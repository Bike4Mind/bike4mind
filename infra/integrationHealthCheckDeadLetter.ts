import { runsScheduledJobs } from './constants';
import { createEventBusDeadLetter } from './eventBusDeadLetter';

const dlq = runsScheduledJobs
  ? new sst.aws.Queue('integrationHealthCheckDlq', {
      transform: { queue: { messageRetentionSeconds: 1209600 } },
    })
  : undefined;

export const integrationHealthCheckDeadLetter = dlq
  ? createEventBusDeadLetter('integrationHealthCheckDlq', dlq)
  : undefined;
