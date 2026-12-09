import { GetQueueAttributesCommand, SQSClient } from '@aws-sdk/client-sqs';
import type { AgentQueueDepth, StatusProbe } from '../registry';
import { isAccessDenied, networkErrorClass } from './shared';

/** A continuation waits for a free slot of the consumer's reserved concurrency; a backlog this deep means runs stall. */
export const AGENT_QUEUE_DEGRADED_WAITING = 50;
export const AGENT_QUEUE_FAIL_WAITING = 500;

let sqsClient: SQSClient | undefined;

export async function readAgentQueueDepth(queueUrl: string, signal?: AbortSignal): Promise<AgentQueueDepth> {
  sqsClient ??= new SQSClient({});
  const result = await sqsClient.send(
    new GetQueueAttributesCommand({ QueueUrl: queueUrl, AttributeNames: ['ApproximateNumberOfMessages'] }),
    { abortSignal: signal }
  );
  const waiting = Number(result.Attributes?.ApproximateNumberOfMessages);
  return { waiting: Number.isInteger(waiting) && waiting >= 0 ? waiting : null };
}

export const agentQueueProbe: StatusProbe = {
  key: 'queue.agents',
  componentKey: 'agents',
  tier: 'public',
  intervalSec: 60,
  hysteresis: { fail: 3, recover: 5 },
  failImpact: 'partial',
  async run(ctx) {
    if (!ctx.agentQueue) return { outcome: 'skipped', errorClass: 'not_configured' };
    const start = ctx.nowMs();
    let depth: AgentQueueDepth;
    try {
      depth = await ctx.agentQueue.depth(ctx.signal);
    } catch (error) {
      if (isAccessDenied(error)) return { outcome: 'skipped', errorClass: 'not_authorized' };
      const errorClass = networkErrorClass(error) === 'timeout' ? 'timeout' : 'queue_error';
      return {
        outcome: 'fail',
        latencyMs: ctx.nowMs() - start,
        errorClass,
        errorDetail: 'The agent queue could not be read',
      };
    }
    const latencyMs = ctx.nowMs() - start;
    if (depth.waiting === null) return { outcome: 'skipped', errorClass: 'no_data' };
    if (depth.waiting < AGENT_QUEUE_DEGRADED_WAITING) return { outcome: 'ok', latencyMs };
    return {
      outcome: depth.waiting >= AGENT_QUEUE_FAIL_WAITING ? 'fail' : 'degraded',
      latencyMs,
      errorClass: 'queue_backlog',
      errorDetail: `${depth.waiting} agent steps are waiting to run`,
    };
  },
};
