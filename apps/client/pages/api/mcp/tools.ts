/**
 * GET /api/mcp/tools - the MCP tools overlays advertise, filtered to what the caller may use: an entry
 * is listed when the API key holds any of its scopes (a session caller passes the scope check, as at
 * the gate) and the caller holds its entitlement, if it names one.
 */
import type { ApiKeyScopeValue } from '@bike4mind/common';
import { premiumMcpTools } from '@bike4mind/server-utils/premium-generated/premiumMcpTools.generated';
import { holdsApiKeyScope } from '@bike4mind/server-utils/middlewares/apiKeyScopeGate';
import { resolveApiKeyScopeAccess } from '@server/entitlements/apiKeyScopeAccess';
import { asyncHandler } from '@server/middlewares/asyncHandler';
import { baseApi } from '@server/middlewares/baseApi';

// No entries means no scope to require: every authenticated caller gets an empty list.
const ALL_SCOPES = [...new Set(premiumMcpTools.flatMap(tool => tool.requiredScopes))] as ApiKeyScopeValue[];

const handler = baseApi({ requiredScopes: ALL_SCOPES.length > 0 ? ALL_SCOPES : undefined }).get(
  asyncHandler(async (req, res) => {
    const scoped = premiumMcpTools.filter(tool => holdsApiKeyScope(req, [...tool.requiredScopes]));
    const access = scoped.some(tool => tool.requiredEntitlement) ? await resolveApiKeyScopeAccess(req) : undefined;
    const tools = scoped.filter(
      tool => !tool.requiredEntitlement || access?.bypass || access?.entitlements.has(tool.requiredEntitlement)
    );
    return res.status(200).json({ tools });
  })
);

export default handler;
