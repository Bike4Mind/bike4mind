/**
 * GET /api/oauth/authorization-server
 *
 * RFC 8414 authorization-server metadata, mapped from /.well-known/oauth-authorization-server via next.config.mjs
 * rewrites. MCP clients read it to sign in to the hosted MCP endpoint.
 */

import { baseApi } from '@server/middlewares/baseApi';
import { getAuthorizationServerMetadata } from '@server/auth/mcpConnector/metadata';

const handler = baseApi({ auth: false }).get((_req, res) => {
  res.setHeader('Cache-Control', 'public, max-age=3600');
  return res.json(getAuthorizationServerMetadata());
});

export const config = { api: { externalResolver: true } };
export default handler;
