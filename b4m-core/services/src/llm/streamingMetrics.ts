import { CloudWatchClient, PutMetricDataCommand, StandardUnit } from '@aws-sdk/client-cloudwatch';
import type { Logger } from '@bike4mind/observability';

export const CHAT_STREAMING_NAMESPACE = 'Lumina5/LLMStreaming';

/**
 * Fire-and-forget count of 1 in the chat streaming namespace. No-ops outside deployed stages
 * (`SEED_STAGE_NAME` comes from DEFAULT_LAMBDA_ENVIRONMENT in infra/constants.ts). Every dimension
 * value must come from a small fixed set: each new combination is a separately billed metric.
 */
export function emitStreamingCount(
  metricName: string,
  dimensions: Record<string, string>,
  logger?: Pick<Logger, 'warn'>,
  timestamp: Date = new Date()
): void {
  const stage = process.env.SEED_STAGE_NAME;
  if (!stage) return;

  // Fresh client per call: warm Lambda containers outlive their credentials.
  const client = new CloudWatchClient({ region: process.env.AWS_REGION || 'us-east-2' });
  client
    .send(
      new PutMetricDataCommand({
        Namespace: CHAT_STREAMING_NAMESPACE,
        MetricData: [
          {
            MetricName: metricName,
            Value: 1,
            Unit: StandardUnit.Count,
            Timestamp: timestamp,
            Dimensions: [
              { Name: 'Stage', Value: stage },
              ...Object.entries(dimensions).map(([Name, Value]) => ({ Name, Value })),
            ],
          },
        ],
      })
    )
    .catch((error: unknown) => {
      logger?.warn(`Failed to emit ${metricName} metric`, {
        error: error instanceof Error ? error.message : String(error),
      });
    });
}
