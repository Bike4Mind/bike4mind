import { registerContributedToolSideEffects, type ToolSideEffects } from '@bike4mind/common';
import { Logger } from '@bike4mind/observability';
import { premiumToolSideEffects } from '../../premium-generated/premiumToolSideEffects.generated';

// Imported for its side effect by each entrypoint that reaches classifyToolPermission or
// getToolSideEffects (the agent executor and the proactive-message handler; pinned by
// toolSideEffects.registration.repo.test.ts). A process entered anywhere else sees only
// core's table, so a contributed tool there is unclassified and needs approval.
const merged: Record<string, ToolSideEffects> = {};
for (const contribution of premiumToolSideEffects) {
  for (const [name, value] of Object.entries(contribution)) {
    if (name in merged && merged[name] !== value) {
      throw new Error(`Contributed tool side effects: "${name}" is classified differently by two packages`);
    }
    merged[name] = value;
  }
}

const { skippedDuplicates } = registerContributedToolSideEffects(merged);
if (skippedDuplicates.length > 0) {
  Logger.warn('Skipped contributed tool side effects that repeat a core classification', { keys: skippedDuplicates });
}
