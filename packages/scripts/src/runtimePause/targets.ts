/**
 * Runtime pause works at the AWS event source: a queue consumer is paused by disabling its Lambda
 * event source mapping (messages stay on the queue and their receive count does not move), and a
 * scheduled job by disabling its EventBridge rule (the job never fires). Neither reads MongoDB, so
 * a pause holds through database maintenance. Runbook: docs/runtime-pause.md
 */

export type TargetKind = 'queue-consumer' | 'scheduled-job';

/** `transitioning` covers the in-between states (an ESM that is Creating, Updating, Deleting, ...). */
export type ActivationState = 'enabled' | 'disabled' | 'transitioning';

/**
 * What this tool wrote onto a resource it disabled. Its presence is the only thing that lets
 * resume touch a resource, so one that was already disabled before a pause stays disabled.
 */
export type PauseRecord = {
  priorState: 'ENABLED';
  pausedAt: string;
  pausedBy: string;
  reason: string;
};

export type PauseTarget = {
  kind: TargetKind;
  /** Operator-facing name: the SST component name, e.g. `fabFileVectorize` or `spendMonitor`. */
  name: string;
  /** The resource that is toggled and tagged: the event source mapping ARN, or the rule ARN. */
  resourceArn: string;
  state: ActivationState;
  pauseRecord?: PauseRecord;
};

const TAG_PREFIX = 'b4m:runtime-pause:';

export const PAUSE_TAG_KEYS = {
  priorState: `${TAG_PREFIX}prior-state`,
  pausedAt: `${TAG_PREFIX}paused-at`,
  pausedBy: `${TAG_PREFIX}paused-by`,
  reason: `${TAG_PREFIX}reason`,
} as const;

const MAX_TAG_VALUE_LENGTH = 256;

/** Lambda and EventBridge tag values allow letters, digits, whitespace and `_ . : / = + - @`. */
export function toTagValue(value: string): string {
  return value
    .replace(/[^\p{L}\p{N}\s_.:/=+\-@]/gu, '-')
    .slice(0, MAX_TAG_VALUE_LENGTH)
    .trim();
}

export function pauseRecordToTags(record: PauseRecord): Record<string, string> {
  return {
    [PAUSE_TAG_KEYS.priorState]: record.priorState,
    [PAUSE_TAG_KEYS.pausedAt]: toTagValue(record.pausedAt),
    [PAUSE_TAG_KEYS.pausedBy]: toTagValue(record.pausedBy),
    [PAUSE_TAG_KEYS.reason]: toTagValue(record.reason),
  };
}

/** Only a resource whose prior-state tag says ENABLED is one this tool paused. */
export function pauseRecordFromTags(tags: Record<string, string>): PauseRecord | undefined {
  if (tags[PAUSE_TAG_KEYS.priorState] !== 'ENABLED') return undefined;
  return {
    priorState: 'ENABLED',
    pausedAt: tags[PAUSE_TAG_KEYS.pausedAt] ?? '',
    pausedBy: tags[PAUSE_TAG_KEYS.pausedBy] ?? '',
    reason: tags[PAUSE_TAG_KEYS.reason] ?? '',
  };
}

// SST names a component's queue or rule `<app>-<stage>-<component>Queue|Rule-<8 chars from
// PRETTY_CHARS>` (sst/platform naming.ts physicalName; app and stage may be truncated or dropped,
// and the component part is alphanumeric). A raw Pulumi resource outside a component is
// autonamed `<name>-<7 hex chars>`.
const RANDOM_SUFFIX = /-(?:[abcdefhkmnorstuvwxz]{8}|[0-9a-f]{7})$/;

function componentName(physicalName: string, resourceSuffix: RegExp): string {
  const withoutRandom = physicalName.replace(/\.fifo$/, '').replace(RANDOM_SUFFIX, '');
  const lastSegment = withoutRandom.split('-').at(-1) ?? withoutRandom;
  return lastSegment.replace(resourceSuffix, '');
}

export function queueNameFromArn(queueArn: string): string {
  return componentName(queueArn.split(':').at(-1) ?? queueArn, /Queue$/);
}

export function ruleNameFromPhysicalName(ruleName: string): string {
  return componentName(ruleName, /Rule$/);
}
