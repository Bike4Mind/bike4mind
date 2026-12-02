import { registerContributedToolSideEffects } from '@bike4mind/common';
import { Logger } from '@bike4mind/observability';
import { premiumToolSideEffects } from '../../premium-generated/premiumToolSideEffects.generated';
import { mergeContributedToolSideEffects } from './mergeContributedToolSideEffects';

// Imported for its side effect by each entrypoint that classifies tool calls at run time (the agent
// executor; pinned by toolSideEffects.registration.repo.test.ts). A process entered anywhere else sees
// only core's table, so a contributed tool there is unclassified and needs approval.
const { merged, rejected } = mergeContributedToolSideEffects(premiumToolSideEffects);
if (rejected.length > 0) {
  Logger.error('Rejected contributed tool side effects', { rejected });
}

try {
  const { skippedDuplicates } = registerContributedToolSideEffects(merged);
  if (skippedDuplicates.length > 0) {
    Logger.warn('Skipped contributed tool side effects that repeat a core classification', {
      keys: skippedDuplicates,
    });
  }
} catch (error) {
  Logger.error('Contributed tool side effects were not registered', { error });
}
