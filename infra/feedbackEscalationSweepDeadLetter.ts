import { runsScheduledJobs } from './constants';
import { createEventBusDeadLetter } from './eventBusDeadLetter';

// One message per failed hourly run; the next run is the retry, so a message is for diagnosis.
const feedbackEscalationSweepDlq = runsScheduledJobs
  ? new sst.aws.Queue('feedbackEscalationSweepDlq', {
      transform: { queue: { messageRetentionSeconds: 1209600 } },
    })
  : undefined;

export const feedbackEscalationSweepDeadLetter = feedbackEscalationSweepDlq
  ? createEventBusDeadLetter('FeedbackEscalationSweep', feedbackEscalationSweepDlq)
  : undefined;
