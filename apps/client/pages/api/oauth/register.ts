/**
 * POST /api/oauth/register: RFC 7591 dynamic client registration for MCP connectors (server/auth/mcpConnector/
 * register.ts). Unauthenticated by design, so it is rate-limited per client IP and, for requests that pass validation,
 * across all callers.
 */
import type { Request, Response } from 'express';
import { MCP_DCR_GLOBAL_PER_HOUR, MCP_DCR_PER_IP_PER_HOUR } from '@bike4mind/common';
import { rateLimit } from '@bike4mind/server-utils/middlewares/rateLimit';
import { baseApi } from '@server/middlewares/baseApi';
import { logOAuthError } from '@server/auth/oauthErrorLog';
import {
  parseRegistration,
  storeRegistration,
  type RegistrationResult,
  type ValidRegistration,
} from '@server/auth/mcpConnector/register';

const HOUR_MS = 60 * 60 * 1000;

const validated = new WeakMap<object, ValidRegistration>();

const send = (req: Request, res: Response, { status, body }: RegistrationResult) => {
  if (status >= 400) {
    logOAuthError(req.logger, { route: 'oauth/register', clientId: undefined, error: String(body.error), status });
  }
  res.setHeader('Cache-Control', 'no-store');
  return res.status(status).json(body);
};

const handler = baseApi({ auth: false, allowedMethods: ['POST'] })
  .use(rateLimit({ bucket: 'oauth/register', limit: MCP_DCR_PER_IP_PER_HOUR, windowMs: HOUR_MS }))
  .use((req, res, next) => {
    const parsed = parseRegistration(req.body);
    if ('refusal' in parsed) return send(req, res, parsed.refusal);
    validated.set(req, parsed.registration);
    return next();
  })
  .use(
    rateLimit({ bucket: 'oauth/register', subject: () => 'global', limit: MCP_DCR_GLOBAL_PER_HOUR, windowMs: HOUR_MS })
  )
  .post(async (req, res) => send(req, res, await storeRegistration(validated.get(req)!)));

export const config = { api: { externalResolver: true } };
export default handler;
