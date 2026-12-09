import { randomUUID } from 'node:crypto';
import { cacheRepository } from '@bike4mind/database/models/infra/ops/CacheModel';

/** Tool calls one MCP key may have running at once. */
export const MCP_MAX_IN_FLIGHT = 4;
// Outlives the 25s hosted wait budget; bounds a slot whose Lambda died before releasing it.
const LEASE_MS = 30_000;

/**
 * Takes one of the key's in-flight slots. Held in the shared cache because one Lambda instance serves one request at
 * a time, so process memory cannot see the key's other calls. Resolves to a release function, or null when full.
 */
export async function acquireToolCallSlot(keyId: string): Promise<(() => Promise<void>) | null> {
  const key = `mcp-inflight:${keyId}`;
  const holderId = randomUUID();
  if (!(await cacheRepository.tryAcquireLease(key, holderId, MCP_MAX_IN_FLIGHT, LEASE_MS))) return null;
  return () => cacheRepository.releaseLease(key, holderId);
}

/**
 * Handshakes are not charged to the key's own limiter (a stateless client sends two before every tool call), so they
 * get their own per-key window: twice the key's per-minute ceiling, room for a handshake pair per allowed call.
 * Resolves to the seconds to wait when the window is full, else null.
 */
export async function chargeHandshake(keyId: string, requestsPerMinute: number): Promise<number | null> {
  const { success, expiresAt } = await cacheRepository.tryIncrementWithinLimitFixedWindow(
    `mcp-handshake:${keyId}`,
    2 * requestsPerMinute,
    60_000
  );
  return success ? null : Math.max(1, Math.ceil((expiresAt.getTime() - Date.now()) / 1000));
}
