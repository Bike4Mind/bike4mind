import { appFilesBucket } from './buckets';
import { agentContinuationQueue } from './queues';
import { realtimeHealthAlarms } from './serviceHealthAlarms';
import {
  FILES_PROBE_PREFIX,
  STATUS_AGENT_QUEUE_URL_ENV,
  STATUS_FILES_BUCKET_ENV,
  STATUS_REALTIME_ALARMS_ENV,
} from '../packages/server-utils/src/status/probes/probeTargets';
import { STATUS_PRODUCT_SECRET_PREFIX } from '../packages/server-utils/src/status/productCredentials';

// Read-only grants for the status tick's storage, queue, alarm and Bedrock model-list probes, and the env naming their
// targets. The runtime skips a probe whose target is unset; a named target without the grant reads as not authorized.
const alarms = realtimeHealthAlarms;
const partition = aws.getPartitionOutput().partition;
const accountId = aws.getCallerIdentityOutput().accountId;
const region = aws.getRegionOutput().name;

export const statusProbeAccess = {
  environment: {
    [STATUS_FILES_BUCKET_ENV]: appFilesBucket.name,
    [STATUS_AGENT_QUEUE_URL_ENV]: agentContinuationQueue.url,
    ...(alarms.length > 0
      ? { [STATUS_REALTIME_ALARMS_ENV]: $util.all(alarms.map(alarm => alarm.name)).apply(names => names.join(',')) }
      : {}),
  },
  // Kept as literal arrays on this object (not spread from consts) so the self-host parity inventory reads their
  // actions. The web server role's inline policy is near the IAM size limit, so web.ts inlines probeReads and
  // attaches productTokenReads as a managed policy.
  probeReads: [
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
  // External product detail tokens: only secrets under the fixed prefix, decrypted only through Secrets Manager.
  productTokenReads: [
    {
      actions: ['secretsmanager:GetSecretValue'],
      resources: [
        $interpolate`arn:${partition}:secretsmanager:${region}:${accountId}:secret:${STATUS_PRODUCT_SECRET_PREFIX}*`,
      ],
    },
    {
      actions: ['kms:Decrypt'],
      resources: [$interpolate`arn:${partition}:kms:${region}:${accountId}:key/*`],
      conditions: [
        {
          test: 'StringEquals',
          variable: 'kms:ViaService',
          values: [$interpolate`secretsmanager.${region}.amazonaws.com`],
        },
      ],
    },
  ],
};
