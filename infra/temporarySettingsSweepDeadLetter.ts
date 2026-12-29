import { runsScheduledJobs } from './constants';
import { createEventBusDeadLetter } from './eventBusDeadLetter';

const temporarySettingsSweepDlq = runsScheduledJobs
  ? new sst.aws.Queue('temporarySettingsSweepDlq', {
      transform: { queue: { messageRetentionSeconds: 1209600 } },
    })
  : undefined;

export const temporarySettingsSweepDeadLetter = temporarySettingsSweepDlq
  ? createEventBusDeadLetter('TemporarySettingsSweep', temporarySettingsSweepDlq)
  : undefined;
