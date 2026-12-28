import { SlackConnectionStatusResponseSchema } from '@bike4mind/common/slack/userLink';
import type { ApiClient } from '../auth/ApiClient';
import { logger } from './Logger';

const PROBE_TIMEOUT_MS = 5_000;

const probeSlackConnection = async (apiClient: Pick<ApiClient, 'get'>): Promise<boolean> => {
  try {
    const body = await apiClient.get<unknown>('/api/slack/connection-status', { timeout: PROBE_TIMEOUT_MS });
    const parsed = SlackConnectionStatusResponseSchema.safeParse(body);
    return parsed.success && parsed.data.status === 'connected';
  } catch {
    // Keep server responses and request credentials out of diagnostics.
    logger.debug('[slack] Connection-status lookup failed; hiding the Slack tools until the next build.');
    return false;
  }
};

/** Per client, so signing in as someone else asks again. */
const probes = new WeakMap<Pick<ApiClient, 'get'>, Promise<boolean>>();

/**
 * Whether the signed-in user's Slack is connected: the same status that gates the Slack tools in chat
 * and agent mode. A yes is cached for the client's lifetime (the server re-checks the link on every
 * call, so a later disconnect answers "not connected"); a no is not, so a later build re-checks.
 */
export const isSlackConnected = (apiClient: Pick<ApiClient, 'get'>): Promise<boolean> => {
  const known = probes.get(apiClient);
  if (known) return known;
  const probe = probeSlackConnection(apiClient).then(connected => {
    if (!connected) probes.delete(apiClient);
    return connected;
  });
  probes.set(apiClient, probe);
  return probe;
};
