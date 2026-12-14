/**
 * POST /api/oauth/register: RFC 7591 dynamic client registration for MCP connectors (server/auth/mcpConnector/
 * register.ts). Unauthenticated by design, so it is rate-limited per client IP and across all callers.
 */
import { MCP_DCR_GLOBAL_PER_HOUR, MCP_DCR_PER_IP_PER_HOUR } from '@bike4mind/common';
import { rateLimit } from '@bike4mind/server-utils/middlewares/rateLimit';
import { baseApi } from '@server/middlewares/baseApi';
import { logOAuthError } from '@server/auth/oauthErrorLog';
import { registerConnector } from '@server/auth/mcpConnector/register';

const HOUR_MS = 60 * 60 * 1000;

const handler = baseApi({ auth: false, allowedMethods: ['POST'] })
  .use(rateLimit({ bucket: 'oauth/register', limit: MCP_DCR_PER_IP_PER_HOUR, windowMs: HOUR_MS }))
  .use(
    rateLimit({ bucket: 'oauth/register', subject: () => 'global', limit: MCP_DCR_GLOBAL_PER_HOUR, windowMs: HOUR_MS })
  )
  .post(async (req, res) => {
    const { status, body } = await registerConnector(req.body);
    if (status >= 400) {
      logOAuthError(req.logger, { route: 'oauth/register', clientId: undefined, error: String(body.error), status });
    }
    res.setHeader('Cache-Control', 'no-store');
    return res.status(status).json(body);
  });

export const config = { api: { externalResolver: true } };
export default handler;
