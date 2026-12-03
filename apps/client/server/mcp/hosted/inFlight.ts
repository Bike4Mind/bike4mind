import { randomUUID } from 'node:crypto';
import { cacheRepository } from '@bike4mind/database';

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
