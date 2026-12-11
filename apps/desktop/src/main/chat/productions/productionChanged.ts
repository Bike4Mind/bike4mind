import { normalizeProductionId, type SessionStore } from '../SessionStore';

/** The director's tools in productionTools.ts; each one writes to the production it is called for. */
export const isProductionTool = (name: string): boolean => name.startsWith('production_');

/** The production a session directs, so a tool call there can tell the open editor to re-read it. */
export async function changedProductionId(
  sessionId: string,
  sessions: Pick<SessionStore, 'get'>
): Promise<string | null> {
  const session = await sessions.get(sessionId);
  return normalizeProductionId(session?.productionId) ?? null;
}
