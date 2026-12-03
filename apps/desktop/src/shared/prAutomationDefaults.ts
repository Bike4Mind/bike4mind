import type { PrOption } from './pullRequest';

/** Which PR automations a newly bound PR starts with, from Settings. See PrMonitor.applyAutomationDefaults. */
export type PrAutomationDefaults = Record<PrDefaultOption, boolean>;

/** autoReview is left out: it belongs to reviewer bindings only, which these author defaults never arm. */
export type PrDefaultOption = Exclude<PrOption, 'autoReview'>;

export const PR_AUTOMATION_OPTIONS: readonly PrDefaultOption[] = ['autoFix', 'autoMerge', 'autoArchive'];

export const DEFAULT_PR_AUTOMATIONS: PrAutomationDefaults = { autoFix: false, autoMerge: false, autoArchive: false };

export function isPrOption(value: unknown): value is PrDefaultOption {
  return PR_AUTOMATION_OPTIONS.includes(value as PrDefaultOption);
}

/** Anything but an explicit `true` reads as off, the side that cannot merge anything. */
export function parsePrAutomationDefaults(value: unknown): PrAutomationDefaults {
  const stored = typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {};
  return {
    autoFix: stored.autoFix === true,
    autoMerge: stored.autoMerge === true,
    autoArchive: stored.autoArchive === true,
  };
}
