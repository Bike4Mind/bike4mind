import { findDrift, planPause, planResume, selectTargets, type PlannedAction, type TargetSelector } from './plan';
import type { PauseRecord, PauseTarget } from './targets';

export type RuntimePauseGateway = {
  listTargets(): Promise<PauseTarget[]>;
  setEnabled(target: PauseTarget, enabled: boolean): Promise<void>;
  writePauseRecord(target: PauseTarget, record: PauseRecord): Promise<void>;
  clearPauseRecord(target: PauseTarget): Promise<void>;
  callerIdentity(): Promise<string>;
};

export type RunOptions =
  | { command: 'status' }
  | { command: 'pause'; selector: TargetSelector; apply: boolean; reason: string; now: Date }
  | { command: 'resume'; selector: TargetSelector; apply: boolean };

export type RunResult = { ok: boolean; lines: string[] };

function describe(target: PauseTarget): string {
  return `${target.kind} ${target.name}`;
}

function describeAction(action: PlannedAction): string {
  switch (action.type) {
    case 'pause':
      return `disable ${describe(action.target)}${action.repair ? ' (re-pause after drift)' : ''}`;
    case 'resume':
      return `enable ${describe(action.target)}`;
    case 'clear-tags':
      return `clear pause tags on ${describe(action.target)} (already enabled)`;
    case 'skip':
      return `skip ${describe(action.target)}: ${action.why}`;
    case 'blocked':
      return `BLOCKED ${describe(action.target)}: ${action.why}`;
  }
}

async function execute(action: PlannedAction, gateway: RuntimePauseGateway): Promise<void> {
  switch (action.type) {
    case 'pause':
      await gateway.writePauseRecord(action.target, action.record);
      await gateway.setEnabled(action.target, false);
      return;
    case 'resume':
      await gateway.setEnabled(action.target, true);
      await gateway.clearPauseRecord(action.target);
      return;
    case 'clear-tags':
      await gateway.clearPauseRecord(action.target);
      return;
    case 'skip':
    case 'blocked':
      return;
  }
}

function statusLines(targets: PauseTarget[]): string[] {
  const paused = targets.filter(target => target.pauseRecord);
  const drift = new Set(findDrift(targets));
  const lines = [`${targets.length} pausable resources, ${paused.length} paused by runtime-pause.`];
  for (const target of targets) {
    const record = target.pauseRecord;
    const pausedNote = record ? ` paused at ${record.pausedAt} by ${record.pausedBy}: ${record.reason}` : '';
    const driftNote = drift.has(target) ? '  DRIFT: tagged paused but enabled; re-run pause or resume' : '';
    lines.push(`  ${target.state.padEnd(13)} ${describe(target)}${pausedNote}${driftNote}`);
  }
  return lines;
}

export async function runRuntimePause(options: RunOptions, gateway: RuntimePauseGateway): Promise<RunResult> {
  const targets = await gateway.listTargets();
  if (options.command === 'status') {
    return { ok: findDrift(targets).length === 0, lines: statusLines(targets) };
  }

  const selected = selectTargets(targets, options.selector);
  const actions =
    options.command === 'pause'
      ? planPause(selected, {
          priorState: 'ENABLED',
          pausedAt: options.now.toISOString(),
          pausedBy: options.apply ? await gateway.callerIdentity() : 'dry-run',
          reason: options.reason,
        })
      : planResume(selected);

  const prefix = options.apply ? '' : '[dry-run] would ';
  const lines: string[] = [];
  let ok = true;
  for (const action of actions) {
    if (action.type === 'blocked') ok = false;
    if (!options.apply) {
      lines.push(`${prefix}${describeAction(action)}`);
      continue;
    }
    try {
      await execute(action, gateway);
      lines.push(describeAction(action));
    } catch (error) {
      ok = false;
      const message = error instanceof Error ? error.message : String(error);
      lines.push(`FAILED ${describeAction(action)}: ${message}`);
    }
  }
  if (!options.apply) lines.push('Dry run: nothing changed. Add --apply to make these changes.');
  return { ok, lines };
}
