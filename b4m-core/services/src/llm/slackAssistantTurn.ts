import { SLACK_ASSISTANT_READ_TOOL_NAMES, type SlackAssistantBackend } from '@bike4mind/common';

/**
 * Whether this chat turn gets the Slack read tools, and the backend they run on. Connecting Slack is
 * the opt-in, so the tools join every eligible turn while the link is connected; per turn and never
 * persisted. A turn that suppresses the user's integrations (a curated surface, or a prompt the user
 * did not author) gets neither the tools nor the backend, so naming the tools in the request cannot
 * bring them back either.
 */
export function resolveTurnSlackTools(input: {
  backend: SlackAssistantBackend | null;
  skipAutoOffers: boolean;
  userIntegrationsDisabled: boolean;
  deniedTools: readonly string[] | undefined;
}): { backend: SlackAssistantBackend | undefined; offer: string[] } {
  if (!input.backend || input.userIntegrationsDisabled) return { backend: undefined, offer: [] };
  const offer = input.skipAutoOffers
    ? []
    : SLACK_ASSISTANT_READ_TOOL_NAMES.filter(tool => !input.deniedTools?.includes(tool));
  return { backend: input.backend, offer };
}
