import { describe, expect, it, vi } from 'vitest';
import { AGENT_QUEUE_DEGRADED_WAITING, AGENT_QUEUE_FAIL_WAITING, agentQueueProbe } from './agentQueue';
import { clock, makeContext } from './__fixtures__/context';

const queue = (waiting: number | null) => ({ depth: vi.fn(async () => ({ waiting })) });

describe('queue.agents', () => {
  it('is a public-tier partial probe on agents, every minute at 3/5', () => {
    expect(agentQueueProbe).toMatchObject({
      key: 'queue.agents',
      componentKey: 'agents',
      tier: 'public',
      intervalSec: 60,
      hysteresis: { fail: 3, recover: 5 },
      failImpact: 'partial',
    });
  });

  it('is skipped without a queue', async () => {
    expect(await agentQueueProbe.run(makeContext())).toEqual({ outcome: 'skipped', errorClass: 'not_configured' });
  });

  it.each([
    [0, 'ok'],
    [AGENT_QUEUE_DEGRADED_WAITING - 1, 'ok'],
    [AGENT_QUEUE_DEGRADED_WAITING, 'degraded'],
    [AGENT_QUEUE_FAIL_WAITING - 1, 'degraded'],
    [AGENT_QUEUE_FAIL_WAITING, 'fail'],
  ])('%i waiting is %s', async (waiting, outcome) => {
    const result = await agentQueueProbe.run(makeContext({ agentQueue: queue(waiting), nowMs: clock(0, 12) }));
    expect(result).toMatchObject({ outcome, latencyMs: 12 });
    if (outcome !== 'ok') expect(result.errorClass).toBe('queue_backlog');
  });

  it('is skipped when the queue reports no depth', async () => {
    expect(await agentQueueProbe.run(makeContext({ agentQueue: queue(null) }))).toEqual({
      outcome: 'skipped',
      errorClass: 'no_data',
    });
  });

  it('passes the signal to the read', async () => {
    const target = queue(0);
    const signal = new AbortController().signal;
    await agentQueueProbe.run(makeContext({ agentQueue: target, signal }));
    expect(target.depth).toHaveBeenCalledWith(signal);
  });

  it('fails on a queue error with a fixed detail', async () => {
    const result = await agentQueueProbe.run(
      makeContext({ agentQueue: { depth: async () => Promise.reject(new Error('sdk-internal-detail-7f3a')) } })
    );
    expect(result).toMatchObject({ outcome: 'fail', errorClass: 'queue_error' });
    expect(JSON.stringify(result)).not.toContain('sdk-internal-detail-7f3a');
  });

  it('is skipped, not failed, without the read grant', async () => {
    const denied = Object.assign(new Error('denied'), { name: 'AccessDeniedException' });
    const result = await agentQueueProbe.run(
      makeContext({ agentQueue: { depth: async () => Promise.reject(denied) } })
    );
    expect(result).toEqual({ outcome: 'skipped', errorClass: 'not_authorized' });
  });
});
