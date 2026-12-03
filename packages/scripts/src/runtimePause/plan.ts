import type { PauseRecord, PauseTarget } from './targets';

export type TargetSelector = {
  queues: string[];
  jobs: string[];
  allQueues: boolean;
  allJobs: boolean;
};

/**
 * `pause` tags the resource first and then disables it; `resume` enables it first and then clears
 * the tags. Either way a half-applied step leaves a tagged, enabled resource, which `status`
 * reports as drift and a re-run repairs, rather than a disabled resource nothing remembers.
 */
export type PlannedAction =
  | { type: 'pause'; target: PauseTarget; record: PauseRecord; repair: boolean }
  | { type: 'resume'; target: PauseTarget }
  | { type: 'clear-tags'; target: PauseTarget }
  | { type: 'skip'; target: PauseTarget; why: string }
  | { type: 'blocked'; target: PauseTarget; why: string };

export function hasSelection(selector: TargetSelector): boolean {
  return selector.allQueues || selector.allJobs || selector.queues.length > 0 || selector.jobs.length > 0;
}

/** Fails on any name that matches nothing, so a typo never quietly pauses less than asked. */
export function selectTargets(targets: PauseTarget[], selector: TargetSelector): PauseTarget[] {
  const queueConsumers = targets.filter(target => target.kind === 'queue-consumer');
  const scheduledJobs = targets.filter(target => target.kind === 'scheduled-job');

  const selected = new Set<PauseTarget>();
  const addAll = (list: PauseTarget[]) => list.forEach(target => selected.add(target));
  if (selector.allQueues) addAll(queueConsumers);
  if (selector.allJobs) addAll(scheduledJobs);

  const unknown: string[] = [];
  const addByName = (list: PauseTarget[], names: string[], label: string) => {
    for (const name of names) {
      const matches = list.filter(target => target.name.toLowerCase() === name.toLowerCase());
      if (matches.length === 0) unknown.push(`${label} "${name}"`);
      addAll(matches);
    }
  };
  addByName(queueConsumers, selector.queues, 'queue');
  addByName(scheduledJobs, selector.jobs, 'job');

  if (unknown.length > 0) {
    throw new Error(`No match for ${unknown.join(', ')}. Run \`status\` to list the names on this stage.`);
  }
  return targets.filter(target => selected.has(target));
}

export function planPause(targets: PauseTarget[], record: PauseRecord): PlannedAction[] {
  return targets.map((target): PlannedAction => {
    if (target.state === 'transitioning') {
      return { type: 'blocked', target, why: 'resource is changing state; retry in a minute' };
    }
    if (target.pauseRecord) {
      return target.state === 'disabled'
        ? { type: 'skip', target, why: 'already paused' }
        : // Drift: something re-enabled a paused resource. Keep the original record.
          { type: 'pause', target, record: target.pauseRecord, repair: true };
    }
    return target.state === 'disabled'
      ? { type: 'skip', target, why: 'already disabled before this pause; left untouched' }
      : { type: 'pause', target, record, repair: false };
  });
}

export function planResume(targets: PauseTarget[]): PlannedAction[] {
  return targets.map((target): PlannedAction => {
    if (target.state === 'transitioning') {
      return { type: 'blocked', target, why: 'resource is changing state; retry in a minute' };
    }
    if (!target.pauseRecord) {
      return target.state === 'disabled'
        ? { type: 'skip', target, why: 'disabled, but not by runtime-pause; left disabled' }
        : { type: 'skip', target, why: 'not paused' };
    }
    return target.state === 'disabled' ? { type: 'resume', target } : { type: 'clear-tags', target };
  });
}

/** Tagged as paused but actually enabled: a deploy or a manual change re-enabled it. */
export function findDrift(targets: PauseTarget[]): PauseTarget[] {
  return targets.filter(target => target.pauseRecord && target.state === 'enabled');
}
