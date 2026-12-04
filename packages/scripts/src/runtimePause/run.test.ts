import { describe, expect, it } from 'vitest';
import type { TargetSelector } from './plan';
import { runRuntimePause, type RuntimePauseGateway } from './run';
import type { PauseRecord, PauseTarget } from './targets';

const NOW = new Date('2026-12-03T10:00:00.000Z');
const OPERATOR = 'assumed-role/ops/alice';

function queue(name: string, state: PauseTarget['state'], pauseRecord?: PauseRecord): PauseTarget {
  return { kind: 'queue-consumer', name, resourceArn: `esm:${name}`, state, pauseRecord };
}

function job(name: string, state: PauseTarget['state'], pauseRecord?: PauseRecord): PauseTarget {
  return { kind: 'scheduled-job', name, resourceArn: `rule:${name}`, state, pauseRecord };
}

/** An in-memory stage: the gateway mutates these targets the way AWS would. */
function fakeStage(initial: PauseTarget[], failOn?: string) {
  const targets = new Map(initial.map(target => [target.resourceArn, { ...target }]));
  const calls: string[] = [];
  const find = (target: PauseTarget) => {
    const stored = targets.get(target.resourceArn);
    if (!stored) throw new Error(`unknown ${target.resourceArn}`);
    return stored;
  };
  const gateway: RuntimePauseGateway = {
    listTargets: async () => [...targets.values()].map(target => ({ ...target })),
    setEnabled: async (target, enabled) => {
      calls.push(`${enabled ? 'enable' : 'disable'} ${target.name}`);
      if (failOn === target.name) throw new Error('AccessDenied');
      find(target).state = enabled ? 'enabled' : 'disabled';
    },
    writePauseRecord: async (target, record) => {
      calls.push(`tag ${target.name}`);
      find(target).pauseRecord = record;
    },
    clearPauseRecord: async target => {
      calls.push(`untag ${target.name}`);
      find(target).pauseRecord = undefined;
    },
    callerIdentity: async () => OPERATOR,
  };
  return { gateway, calls, get: (name: string) => [...targets.values()].find(target => target.name === name) };
}

const select = (selector: Partial<TargetSelector>): TargetSelector => ({
  queues: [],
  jobs: [],
  allQueues: false,
  allJobs: false,
  ...selector,
});

const pause = (selector: Partial<TargetSelector>, apply = true) =>
  ({ command: 'pause', selector: select(selector), apply, reason: 'db maintenance', now: NOW }) as const;
const resume = (selector: Partial<TargetSelector>, apply = true) =>
  ({ command: 'resume', selector: select(selector), apply }) as const;

describe('runRuntimePause', () => {
  it('resume re-enables only what pause disabled, so an already-disabled job stays disabled', async () => {
    const stage = fakeStage([job('spendMonitor', 'enabled'), job('seasonalReport', 'disabled')]);

    await runRuntimePause(pause({ allJobs: true }), stage.gateway);
    expect(stage.get('spendMonitor')).toMatchObject({ state: 'disabled', pauseRecord: { priorState: 'ENABLED' } });
    expect(stage.get('seasonalReport')).toMatchObject({ state: 'disabled', pauseRecord: undefined });

    await runRuntimePause(resume({ allJobs: true }), stage.gateway);
    expect(stage.get('spendMonitor')).toMatchObject({ state: 'enabled', pauseRecord: undefined });
    expect(stage.get('seasonalReport')).toMatchObject({ state: 'disabled', pauseRecord: undefined });
    expect(stage.calls).not.toContain('enable seasonalReport');
  });

  it('records who paused it, when and why', async () => {
    const stage = fakeStage([queue('fabFileVectorize', 'enabled')]);
    await runRuntimePause(pause({ queues: ['fabfilevectorize'] }), stage.gateway);
    expect(stage.get('fabFileVectorize')?.pauseRecord).toEqual({
      priorState: 'ENABLED',
      pausedAt: NOW.toISOString(),
      pausedBy: OPERATOR,
      reason: 'db maintenance',
    });
  });

  it('tags before disabling on pause, and enables before untagging on resume', async () => {
    const stage = fakeStage([queue('riskEvidence', 'enabled')]);
    await runRuntimePause(pause({ queues: ['riskEvidence'] }), stage.gateway);
    await runRuntimePause(resume({ queues: ['riskEvidence'] }), stage.gateway);
    expect(stage.calls).toEqual([
      'tag riskEvidence',
      'disable riskEvidence',
      'enable riskEvidence',
      'untag riskEvidence',
    ]);
  });

  it('is idempotent: a second pause or resume changes nothing', async () => {
    const stage = fakeStage([queue('riskEvidence', 'enabled')]);
    await runRuntimePause(pause({ allQueues: true }), stage.gateway);
    const afterFirstPause = stage.calls.length;
    const second = await runRuntimePause(pause({ allQueues: true }), stage.gateway);
    expect(stage.calls).toHaveLength(afterFirstPause);
    expect(second.lines).toEqual(['skip queue-consumer riskEvidence: already paused']);

    await runRuntimePause(resume({ allQueues: true }), stage.gateway);
    const afterFirstResume = stage.calls.length;
    await runRuntimePause(resume({ allQueues: true }), stage.gateway);
    expect(stage.calls).toHaveLength(afterFirstResume);
  });

  it('resume on a tagged but enabled target only clears the pause record', async () => {
    const record: PauseRecord = { priorState: 'ENABLED', pausedAt: 'earlier', pausedBy: 'bob', reason: 'first' };
    const stage = fakeStage([queue('riskEvidence', 'enabled', record)]);
    await runRuntimePause(resume({ queues: ['riskEvidence'] }), stage.gateway);
    expect(stage.calls).toEqual(['untag riskEvidence']);
    expect(stage.get('riskEvidence')).toMatchObject({ state: 'enabled', pauseRecord: undefined });
  });

  it('resume on an untagged enabled target is skipped as not paused', async () => {
    const stage = fakeStage([queue('riskEvidence', 'enabled')]);
    const result = await runRuntimePause(resume({ queues: ['riskEvidence'] }), stage.gateway);
    expect(stage.calls).toEqual([]);
    expect(result.lines[0]).toBe('skip queue-consumer riskEvidence: not paused');
  });

  it('dry run changes nothing and says so', async () => {
    const stage = fakeStage([queue('riskEvidence', 'enabled')]);
    const result = await runRuntimePause(pause({ allQueues: true }, false), stage.gateway);
    expect(stage.calls).toEqual([]);
    expect(stage.get('riskEvidence')?.state).toBe('enabled');
    expect(result.lines[0]).toBe('[dry-run] would disable queue-consumer riskEvidence');
    expect(result.lines.at(-1)).toContain('Add --apply');
  });

  it('re-pauses a drifted resource and keeps its original pause record', async () => {
    const original: PauseRecord = { priorState: 'ENABLED', pausedAt: 'earlier', pausedBy: 'bob', reason: 'first' };
    const stage = fakeStage([job('spendMonitor', 'enabled', original)]);
    await runRuntimePause(pause({ jobs: ['spendMonitor'] }), stage.gateway);
    expect(stage.get('spendMonitor')).toMatchObject({ state: 'disabled', pauseRecord: original });
  });

  it('status flags drift and fails', async () => {
    const record: PauseRecord = { priorState: 'ENABLED', pausedAt: 't', pausedBy: 'bob', reason: 'r' };
    const stage = fakeStage([job('spendMonitor', 'enabled', record), queue('riskEvidence', 'disabled', record)]);
    const result = await runRuntimePause({ command: 'status' }, stage.gateway);
    expect(result.ok).toBe(false);
    expect(result.lines.find(line => line.includes('spendMonitor'))).toContain('DRIFT');
    expect(result.lines.find(line => line.includes('riskEvidence'))).not.toContain('DRIFT');
  });

  it('status passes when nothing has drifted', async () => {
    const stage = fakeStage([job('spendMonitor', 'enabled')]);
    expect((await runRuntimePause({ command: 'status' }, stage.gateway)).ok).toBe(true);
  });

  it('carries on past a failed resource and reports failure', async () => {
    const stage = fakeStage([queue('a', 'enabled'), queue('b', 'enabled')], 'a');
    const result = await runRuntimePause(pause({ allQueues: true }), stage.gateway);
    expect(result.ok).toBe(false);
    expect(result.lines[0]).toMatch(/^FAILED disable queue-consumer a: AccessDenied/);
    expect(stage.get('a')).toMatchObject({ state: 'enabled', pauseRecord: { priorState: 'ENABLED' } });
    expect(stage.get('b')?.state).toBe('disabled');
  });

  it('refuses a resource that is changing state', async () => {
    const stage = fakeStage([queue('riskEvidence', 'transitioning')]);
    const result = await runRuntimePause(pause({ allQueues: true }), stage.gateway);
    expect(result.ok).toBe(false);
    expect(stage.calls).toEqual([]);
  });

  it('fails loudly on a name that matches nothing', async () => {
    const stage = fakeStage([queue('riskEvidence', 'enabled')]);
    await expect(runRuntimePause(pause({ queues: ['riskEvidance'] }), stage.gateway)).rejects.toThrow(
      'No match for queue "riskEvidance"'
    );
    expect(stage.calls).toEqual([]);
  });

  it('does not let a job name select a queue consumer', async () => {
    const stage = fakeStage([queue('spendMonitor', 'enabled')]);
    await expect(runRuntimePause(pause({ jobs: ['spendMonitor'] }), stage.gateway)).rejects.toThrow(
      'job "spendMonitor"'
    );
  });
});
