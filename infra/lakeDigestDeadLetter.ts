import { runsScheduledJobs } from './constants';
import { createEventBusDeadLetter } from './eventBusDeadLetter';

const lakeDigestDlq = runsScheduledJobs
  ? new sst.aws.Queue('lakeDigestDlq', {
      transform: { queue: { messageRetentionSeconds: 1209600 } },
    })
  : undefined;

export const lakeDigestDeadLetter = lakeDigestDlq ? createEventBusDeadLetter('LakeDigest', lakeDigestDlq) : undefined;
