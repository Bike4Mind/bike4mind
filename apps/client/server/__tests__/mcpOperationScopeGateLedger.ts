/**
 * Exceptions to mcpOperationScopeGate.test.ts, keyed by the operation's name in the MCP tool map
 * (b4m-core/mcp-server/src/transport/operations.ts). Keep each ledger sorted; every entry carries a reason,
 * and an entry that no longer applies fails the test.
 */

/** Operations whose route does not exist yet. Removed once the route lands, so the gate covers it. */
export const PENDING_ROUTES: Readonly<Record<string, string>> = {
  getMcpConfirmation: 'The pending-action API that serves MCP confirmations has not landed; its path is provisional.',
  withdrawMcpConfirmation:
    'The pending-action API that serves MCP confirmations has not landed; its path is provisional.',
};

/** Operations whose contract is `auth: 'public'`: called anonymously, so no key and no scope applies. */
export const PUBLIC_OPERATIONS: Readonly<Record<string, string>> = {
  listWhatsNew: 'Public release notes; the tool sends no key, so it carries no authority to gate.',
};

/**
 * Operations whose route an MCP key is refused on by design: the route's scopes are outside MCP_API_KEY_SCOPES.
 * The tool that calls it must degrade on the 403.
 */
export const MCP_KEY_REFUSED: Readonly<Record<string, string>> = {
  listModels:
    'Needs ai:chat or ai:generate, which an MCP key never holds; list_public_models answers the 403 with how to get such a key.',
};
