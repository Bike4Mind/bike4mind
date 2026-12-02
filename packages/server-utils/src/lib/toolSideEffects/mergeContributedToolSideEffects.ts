import { describeInvalidContributedToolSideEffect, type ToolSideEffects } from '@bike4mind/common';

export type ToolSideEffectsRejection = { name: string; reason: string };

/**
 * Merges the maps contributed by each package into one registrable map. A name with any invalid entry,
 * or that two packages classify differently, is left out (the tool stays unclassified and needs
 * approval) rather than thrown, because this runs while a process boots.
 */
export function mergeContributedToolSideEffects(contributions: readonly Readonly<Record<string, unknown>>[]): {
  merged: Record<string, ToolSideEffects>;
  rejected: ToolSideEffectsRejection[];
} {
  const merged: Record<string, ToolSideEffects> = {};
  const rejected: ToolSideEffectsRejection[] = [];
  const conflicted = new Set<string>();

  for (const contribution of contributions) {
    for (const [name, value] of Object.entries(contribution)) {
      if (conflicted.has(name)) continue;
      const reason = describeInvalidContributedToolSideEffect(name, value);
      if (reason !== null) {
        delete merged[name];
        conflicted.add(name);
        rejected.push({ name, reason });
        continue;
      }
      if (Object.hasOwn(merged, name) && merged[name] !== value) {
        delete merged[name];
        conflicted.add(name);
        rejected.push({ name, reason: 'classified differently by two packages' });
        continue;
      }
      merged[name] = value as ToolSideEffects;
    }
  }
  return { merged, rejected };
}
