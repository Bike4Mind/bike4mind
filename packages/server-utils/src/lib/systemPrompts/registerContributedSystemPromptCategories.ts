import { registerSystemPromptCategories } from '@bike4mind/common';
import { premiumSystemPromptCategories } from '../../premium-generated/premiumSystemPromptCategories.generated';
import { Logger } from '@bike4mind/observability';

// Imported for its side effect by each surface that lists system prompt categories (the admin
// System Prompts editor). A process entered anywhere else sees only the core categories.
const { coreCollisions, duplicates, rejected } = registerSystemPromptCategories(premiumSystemPromptCategories);
// Debug, not warn: a package may contribute a value core still lists while it moves onto this seam,
// and this module runs on every editor load. The core category stays either way.
if (coreCollisions.length > 0) {
  Logger.debug('Skipped contributed system prompt categories whose value a core category already uses', {
    values: coreCollisions,
  });
}
if (duplicates.length > 0) {
  Logger.warn('Dropped contributed system prompt categories whose value was already contributed', {
    values: duplicates,
  });
}
if (rejected.length > 0) {
  Logger.warn('Dropped contributed system prompt categories that failed validation (malformed value or label)', {
    values: rejected,
  });
}
