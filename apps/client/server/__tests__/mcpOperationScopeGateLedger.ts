/**
 * Exceptions to mcpOperationScopeGate.test.ts, keyed by the operation's name in the MCP tool map
 * (b4m-core/mcp-server/src/transport/operations.ts). Keep each ledger sorted; every entry carries a reason,
 * and an entry that no longer applies fails the test.
 */

/** Operations whose route does not exist yet. Removed once the route lands, so the gate covers it. */
export const PENDING_ROUTES: Readonly<Record<string, string>> = {};

/** Operations whose contract is `auth: 'public'`: called anonymously, so no key and no scope applies. */
export const PUBLIC_OPERATIONS: Readonly<Record<string, string>> = {
  listWhatsNew: 'Public release notes; the tool sends no key, so it carries no authority to gate.',
};

/**
 * Operations whose route an MCP key is refused on by design: the route's scopes are outside MCP_API_KEY_SCOPES.
 * The tool that calls it must degrade on the 403.
 */
export const MCP_KEY_REFUSED: Readonly<Record<string, string>> = {};

/**
 * Operations marked STDIO_ONLY in operationHandlers.ts: only the stdio server calls them, so hosted answers 501 and
 * no page route exists for the gate to run. A tool must still reference each in its stdio path, and a page route
 * appearing for one fails the test.
 */
export const STDIO_ONLY_OPERATIONS: Readonly<Record<string, string>> = {
  createSessionTurn:
    'send_message starts its turn here on stdio. Turns is served by the ChatCompletion service, which hosted cannot import, so hosted starts the turn with sendChatMessage; the route declares its own scopes.',
};

/**
 * Operations whose route is OPTIONAL_ROUTE in operationHandlers.ts: no route file in this tree for the gate to run,
 * and a deployment that does not link it answers 501.
 */
const ADD_ON_ROUTE =
  'Served by an add-on route outside this repository, loaded only where a deployment links it; that route enforces its own scope.';
export const OPTIONAL_ROUTES: Readonly<Record<string, string>> = {
  getBobComparison: ADD_ON_ROUTE,
  getBobQuota: ADD_ON_ROUTE,
  getBobRun: ADD_ON_ROUTE,
  listBobReports: ADD_ON_ROUTE,
  recheckBob: ADD_ON_ROUTE,
  startBobComparison: ADD_ON_ROUTE,
  startBobRun: ADD_ON_ROUTE,
};
