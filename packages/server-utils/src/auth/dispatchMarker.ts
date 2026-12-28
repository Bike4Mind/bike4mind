/**
 * Marks requests this server dispatches to its own routes on behalf of an agent. Membership is object identity, so
 * nothing a caller sends can set it. Each set is held on globalThis so a route bundled into another chunk sees the
 * same one.
 */
function markerSet(name: string): WeakSet<object> {
  const store = globalThis as unknown as Record<symbol, WeakSet<object> | undefined>;
  return (store[Symbol.for(name)] ??= new WeakSet<object>());
}

const mcpDispatched = markerSet('bike4mind.mcp.inProcessDispatch');
const chatDispatched = markerSet('bike4mind.chat.inProcessDispatch');

/**
 * Requests the hosted MCP endpoint dispatches in-process (apps/client/server/mcp/hosted/inProcessTransport.ts). The
 * outer `tools/call` was already charged to the key's rate counters, so apiKeyRateLimit.ts skips these.
 */
export function markInProcessDispatch(req: object): void {
  mcpDispatched.add(req);
}

export function isInProcessDispatch(req: object): boolean {
  return mcpDispatched.has(req);
}

/** Requests a chat tool dispatches in-process. Independent of the MCP mark: a chat dispatch may carry both. */
export function markChatDispatch(req: object): void {
  chatDispatched.add(req);
}

export function isChatDispatch(req: object): boolean {
  return chatDispatched.has(req);
}
