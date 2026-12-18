import '../lib/settings/registerContributedSettings';
import { registerToolbeltAdditions, registerToolbelts, type AgentExtensionContribution } from '@bike4mind/agents';
import { Logger } from '@bike4mind/observability';
import { premiumAgentExtensions } from '../premium-generated/premiumAgentExtensions.generated';

// A field that is not an array counts as one malformed entry, even when it holds a single valid
// entry, matching registerContribution in @bike4mind/agents agentExtensions.ts.
function entriesOf<T>(field: readonly T[] | undefined): readonly T[] {
  if (field == null) return [];
  return Array.isArray(field) ? field : [null as never];
}

// Imported for its side effect by every module that builds a wake act executor, so a contributed
// role resolves to its toolbelt however the wake is entered.
export function registerContributedToolbelts(
  contributions: readonly AgentExtensionContribution[],
  logger: Pick<Logger, 'warn'>
): void {
  const { taken, invalid } = registerToolbelts(contributions.flatMap(c => entriesOf(c?.toolbelts)));
  if (taken.length > 0) {
    logger.warn('Dropped contributed toolbelts whose role is already taken', { roles: taken });
  }
  if (invalid > 0) {
    logger.warn('Dropped malformed contributed toolbelts', { count: invalid });
  }
  // After registerToolbelts, so an addition can target a role contributed in the same batch.
  const additions = registerToolbeltAdditions(contributions.flatMap(c => entriesOf(c?.toolbeltAdditions)));
  if (additions.unknownRoles.length > 0) {
    logger.warn('Dropped toolbelt additions for unknown roles', { roles: additions.unknownRoles });
  }
  if (additions.invalid > 0) {
    logger.warn('Dropped malformed toolbelt additions', { count: additions.invalid });
  }
}

registerContributedToolbelts(premiumAgentExtensions, new Logger({ metadata: { handler: 'deepAgentToolbelts' } }));
