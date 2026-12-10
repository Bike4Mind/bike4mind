/**
 * GET /api/oauth/protected-resource
 *
 * RFC 9728 protected-resource metadata for the hosted MCP endpoint, mapped from
 * /.well-known/oauth-protected-resource/mcp via next.config.mjs rewrites. A 401 from /mcp names this URL in its
 * `WWW-Authenticate` challenge.
 */

import { baseApi } from '@server/middlewares/baseApi';
import { getMcpProtectedResourceMetadata } from '@server/auth/mcpConnector/metadata';

const handler = baseApi({ auth: false }).get((_req, res) => {
  res.setHeader('Cache-Control', 'public, max-age=3600');
  return res.json(getMcpProtectedResourceMetadata());
});

export const config = { api: { externalResolver: true } };
export default handler;
