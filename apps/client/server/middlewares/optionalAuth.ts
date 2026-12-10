import passport from 'passport';
import type { Request, Response, NextFunction } from 'express';
import { apiKeyAuth } from '@server/middlewares/apiKeyAuth';
import { connectorGrantAuth } from '@server/middlewares/connectorGrantAuth';
import type { ApiKeyScopeValue } from '@bike4mind/common';
import { admitsOptionalAuthSession } from '@server/middlewares/oauthRouteGate';

/**
 * Optional authentication for public-facing publish surfaces. Populates
 * `req.user` when the caller presents a valid `X-API-Key` OR a valid Bearer
 * JWT, but NEVER rejects an anonymous request - anonymous viewers must still be
 * able to read a public artifact's comments.
 *
 * The comment overlay widget runs same-origin on the app host, obtains an access
 * token by exchanging the HttpOnly refresh cookie against /api/auth/refreshToken,
 * and sends it as `Authorization: Bearer` - so a signed-in viewer is recognized
 * here and may write. (This same-origin
 * token access is exactly the capability denied to author bundle JS, which is
 * stripped at serve time; only B4M's own trusted overlay can use it.)
 *
 * Writes are gated separately: the route checks `req.user` is present (and the
 * artifact's commentPolicy) before allowing a create. A present-but-INVALID
 * X-API-Key still short-circuits with 401 inside apiKeyAuth (same as the serve
 * handler) - only the *absence* of credentials is treated as anonymous.
 */
type OptionalAuthMiddleware = (req: Request, res: Response, next: NextFunction) => Promise<void>;

/**
 * Builds the middleware with an API-key scope gate: a key that lacks every `requiredScopes`
 * entry gets 403 (it does not degrade to anonymous). Bearer-JWT and anonymous callers are
 * unaffected. `optionalAuth` below is the unscoped form.
 */
export function createOptionalAuth(
  requiredScopes?: ApiKeyScopeValue[],
  { grandfatherLegacyKeys = false }: { grandfatherLegacyKeys?: boolean } = {}
): OptionalAuthMiddleware {
  // An MCP connector token is honoured only on a request the hosted MCP route dispatches; anywhere else it 401s.
  const connectorShim = connectorGrantAuth({ requiredScopes });
  const apiKeyShim = apiKeyAuth(requiredScopes, undefined, { grandfatherLegacyKeys });
  return (req, res, next) => runOptionalAuth([connectorShim, apiKeyShim], req, res, next);
}

type CredentialShim = (req: Request, res: Response, next: NextFunction) => unknown;

/** Runs one credential shim to completion: resolves when it calls next() or returns, rejects on its error. */
async function runShim(shim: CredentialShim, req: Request, res: Response): Promise<void> {
  let shimDone = false;
  await new Promise<void>((resolve, reject) => {
    const cb: NextFunction = (err?: unknown) => {
      shimDone = true;
      if (err) return reject(err instanceof Error ? err : new Error(String(err)));
      resolve();
    };
    Promise.resolve(shim(req, res, cb))
      .then(() => {
        if (!shimDone) resolve();
      })
      .catch(reject);
  });
}

async function runOptionalAuth(
  shims: CredentialShim[],
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> {
  // 1) Connector-token and API-key shims - each passes through when its credential is absent and 401s on an
  //    invalid one.
  for (const shim of shims) {
    await runShim(shim, req, res);
    if (res.headersSent) return;
    if (req.user) return next();
  }

  // 2) Optional Bearer JWT - only when a Bearer Authorization header is present
  //    (skip `ApiKey ...` and other schemes so we don't run the JWT strategy or
  //    log warnings for non-JWT credentials). Fails OPEN to anonymous on an
  //    invalid/expired token (reads stay gated by checkVisibility; writes still
  //    require req.user). Strategy errors are logged for observability.
  if (req.headers.authorization?.startsWith('Bearer ')) {
    const user = await new Promise<Express.User | false>(resolve => {
      passport.authenticate('jwt', { session: false }, (err: Error | null, verified: Express.User | false) => {
        if (err) req.logger?.warn(`[optionalAuth] JWT verify error (continuing anonymous): ${err.message}`);
        resolve(verified);
      })(req, res, () => resolve(false));
    });
    // Admit only a session the shared guard accepts: a pre-MFA session, a relying-party OAuth
    // token or a session that owes MFA enrollment must degrade to anonymous here, or it could mint
    // a gate-proof cookie / write annotations as the subject user on these auth:false routes.
    if (await admitsOptionalAuthSession(user)) req.user = user as Express.User;
  }

  return next();
}

export const optionalAuth: OptionalAuthMiddleware = createOptionalAuth();
