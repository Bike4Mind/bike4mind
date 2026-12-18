/**
 * Requests the hosted MCP endpoint dispatches in-process to a route (inProcessTransport.ts). The outer `tools/call`
 * was already charged to the key's rate counters, so apiKeyRateLimit.ts skips these. Membership is object identity,
 * so nothing a caller sends can set it. Held on globalThis so a route bundled into another chunk sees the same set.
 */
const KEY = Symbol.for('bike4mind.mcp.inProcessDispatch');
const store = globalThis as typeof globalThis & { [KEY]?: WeakSet<object> };
const dispatched = (store[KEY] ??= new WeakSet<object>());

export function markInProcessDispatch(req: object): void {
  dispatched.add(req);
}

export function isInProcessDispatch(req: object): boolean {
  return dispatched.has(req);
}
