import { runsScheduledJobs } from './constants';
import { createEventBusDeadLetter } from './eventBusDeadLetter';

const torExitRefreshDlq = runsScheduledJobs
  ? new sst.aws.Queue('torExitRefreshDlq', {
      transform: { queue: { messageRetentionSeconds: 1209600 } },
    })
  : undefined;

export const torExitRefreshDeadLetter = torExitRefreshDlq
  ? createEventBusDeadLetter('TorExitRefresh', torExitRefreshDlq)
  : undefined;
