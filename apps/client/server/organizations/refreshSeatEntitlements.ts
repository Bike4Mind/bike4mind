import { sendToClient } from '@bike4mind/server-utils/websocket/utils';
import { Logger } from '@bike4mind/observability';
import { Resource } from 'sst';

// Keys the SPA derives from the plan; must stay in sync with useEntitlements and MODEL_CATALOG_QUERY_KEY.
const SEAT_PLAN_QUERY_KEYS = [['entitlements'], ['llm', 'models']];

/**
 * Tells a user's open clients to refetch what an org gives its members, after they join or leave one or
 * its product access changes. Call after the write commits. Best-effort: it logs and never throws.
 */
export async function refreshSeatEntitlements(userId: string): Promise<void> {
  const results = await Promise.allSettled(
    // `async` so a missing endpoint rejects here too, instead of failing the caller's committed write.
    SEAT_PLAN_QUERY_KEYS.map(async queryKey =>
      sendToClient(userId, Resource.websocket.managementEndpoint, { action: 'invalidate_query', queryKey })
    )
  );
  for (const result of results) {
    if (result.status === 'rejected') {
      Logger.globalInstance.warn('[organizations] entitlement refresh failed', { userId, error: result.reason });
    }
  }
}
