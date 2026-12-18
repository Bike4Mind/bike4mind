import { runsScheduledJobs } from './constants';
import { createEventBusDeadLetter } from './eventBusDeadLetter';

const detectionClearCaseDigestDlq = runsScheduledJobs
  ? new sst.aws.Queue('detectionClearCaseDigestDlq', {
      transform: { queue: { messageRetentionSeconds: 1209600 } },
    })
  : undefined;

export const detectionClearCaseDigestDeadLetter = detectionClearCaseDigestDlq
  ? createEventBusDeadLetter('DetectionClearCaseDigest', detectionClearCaseDigestDlq)
  : undefined;
