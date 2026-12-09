import { appFilesBucket } from './buckets';
import { agentContinuationQueue } from './queues';
import { realtimeHealthAlarms } from './serviceHealthAlarms';
import {
  FILES_PROBE_PREFIX,
  STATUS_AGENT_QUEUE_URL_ENV,
  STATUS_FILES_BUCKET_ENV,
  STATUS_REALTIME_ALARMS_ENV,
} from '../packages/server-utils/src/status/probes/probeTargets';

// Read-only grants for the status tick's storage, queue, alarm and Bedrock model-list probes, and the env naming their
// targets. The runtime skips a probe whose target is unset; a named target without the grant reads as not authorized.
const alarms = realtimeHealthAlarms;

export const statusProbeAccess = {
  environment: {
    [STATUS_FILES_BUCKET_ENV]: appFilesBucket.name,
    [STATUS_AGENT_QUEUE_URL_ENV]: agentContinuationQueue.url,
    ...(alarms.length > 0
      ? { [STATUS_REALTIME_ALARMS_ENV]: $util.all(alarms.map(alarm => alarm.name)).apply(names => names.join(',')) }
      : {}),
  },
  permissions: [
    {
      actions: ['s3:ListBucket'],
      resources: [appFilesBucket.arn],
      conditions: [{ test: 'StringEquals', variable: 's3:prefix', values: [FILES_PROBE_PREFIX] }],
    },
    {
      actions: ['sqs:GetQueueAttributes'],
      resources: [agentContinuationQueue.arn],
    },
    ...(alarms.length > 0
      ? [{ actions: ['cloudwatch:DescribeAlarms'], resources: alarms.map(alarm => alarm.arn) }]
      : []),
    // ListFoundationModels has no resource type, so IAM only accepts a wildcard resource for it.
    { actions: ['bedrock:ListFoundationModels'], resources: ['*'] },
  ],
};
