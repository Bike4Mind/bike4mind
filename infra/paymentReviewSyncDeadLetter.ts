import { runsScheduledJobs } from './constants';
import { createEventBusDeadLetter } from './eventBusDeadLetter';

const paymentReviewSyncDlq = runsScheduledJobs
  ? new sst.aws.Queue('paymentReviewSyncDlq', {
      transform: { queue: { messageRetentionSeconds: 1209600 } },
    })
  : undefined;

export const paymentReviewSyncDeadLetter = paymentReviewSyncDlq
  ? createEventBusDeadLetter('PaymentReviewSync', paymentReviewSyncDlq)
  : undefined;
