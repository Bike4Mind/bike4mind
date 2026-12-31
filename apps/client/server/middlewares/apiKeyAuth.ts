import { validateUserApiKey } from '@bike4mind/services/userApiKeyService/validate';
import { accountBlockReasons } from '@bike4mind/services/userService/accountState';
import { userApiKeyRepository } from '@bike4mind/database/models/auth/UserApiKeyModel';
import { User } from '@bike4mind/database/models/auth/UserModel';
import {
  ApiKeyScope,
  ApiKeyScopeValue,
  API_KEY_EXPIRED_ERROR_CODE,
  resolveApiCompletionSource,
  type ScopeForbiddenErrorSchema,
} from '@bike4mind/common';
import { UnauthorizedError, ForbiddenError } from '@bike4mind/server-utils/utils/errors';
import { toApiKeyAuthError } from '@bike4mind/server-utils/auth/apiKeyAuthFailure';
import { logEvent } from '@bike4mind/server-utils/utils/analyticsLog';
import { UserApiKeyEvents, attachOrgApiKeyReach, isOrgServiceAccountOf } from '@bike4mind/common';
import ability from '@bike4mind/server-utils/auth/ability';
import { Request, Response, NextFunction } from 'express';
import { ApiKeyUsageManager } from '@bike4mind/server-utils/managers/apiKeyUsageManager';
import { getClientIp } from '@bike4mind/server-utils/utils/ip';
import { flattenHeaders } from '@bike4mind/server-utils/utils/flattenHeaders';
import { resolveRequestMcpClient } from '@bike4mind/server-utils/utils/resolveRequestUsageSource';
import { exchangeAttribution, resolveApiKeyOwnerType } from '@server/utils/resolveApiKeyOwnerType';
import { extractApiKeyFromHeaders } from '@bike4mind/server-utils/utils/apiKeyRateLimitCheck';
import { createHash } from 'crypto';
import type { z } from 'zod';
import {
  decideScopeGate,
  isLegacyApiKey,
  LEGACY_SCOPE_PASS_LOG,
  parseStagedScopes,
  shouldLogLegacyPass,
  SCOPE_STAGING_ENV_VAR,
} from '@bike4mind/server-utils/middlewares/apiKeyScopeGate';
import { assertAccountStateUsable } from '@bike4mind/server-utils/auth/assertAccountStateUsable';
import { API_KEY_ACCESS_DENIED_MESSAGE, resolveApiKeyAccessTier } from '@bike4mind/server-utils/utils/apiKeyAccessGate';
import {
  apiKeyUpgradeUrl,
  billedRouteRefusal,
  narrowKeyToNonSpending,
  paidScopesRefusal,
} from '@bike4mind/server-utils/utils/apiKeyNonSpendingScopes';
import { resolveRouteTemplate } from '@bike4mind/server-utils/utils/resolveRouteTemplate';
import { recordSideAppRefusal } from '@bike4mind/server-utils/auth/sideAppRefusal';
import { refuseIfSuspendedOwner } from '@bike4mind/server-utils/auth/suspendedApiKeyRefusal';
import { refuseIfExpiredMcpKey } from '@bike4mind/server-utils/auth/expiredApiKeyRefusal';
import {
  adminPermissionsForKeyScopes,
  apiKeyGrantsAdmin,
  withholdAdminRoleExcept,
} from '@bike4mind/server-utils/auth/apiKeyAdminScope';
import { resolveRoleAdminPermissions } from '@bike4mind/server-utils/auth/adminRoles';
import { resolveUntrustedKeyLimits } from '@bike4mind/server-utils/utils/apiKeyTrust';
import { resolveOrgApiKeyReach } from '@server/organizations/orgApiKeyReach';

type ScopeForbiddenDetail = Pick<z.infer<typeof ScopeForbiddenErrorSchema>, 'required_scopes' | 'also_required_scopes'>;

/** Comma-separated scopes of the API key that authenticated the request, on every response past key validation. */
export const API_KEY_SCOPES_HEADER = 'X-Api-Key-Scopes';

/**
 * The typed members of the scope 403 (ScopeForbiddenErrorSchema). Names only what the
 * route requires; the key's own scopes ride in API_KEY_SCOPES_HEADER. A confined key on a
 * scope-less route gets neither.
 */
function scopeForbiddenDetail(
  requiredScopes: ApiKeyScopeValue[] | undefined,
  alsoRequiredScopes: ApiKeyScopeValue[] | undefined
): ScopeForbiddenDetail {
  return {
    ...(requiredScopes?.length ? { required_scopes: requiredScopes } : {}),
    ...(alsoRequiredScopes?.length ? { also_required_scopes: alsoRequiredScopes } : {}),
  };
}

/** Staging is irrelevant to a route that declares no gate; reuse one empty set. */
const NO_STAGED_SCOPES: ReadonlySet<string> = new Set<string>();

/**
 * Hashes an API key for safe logging (avoids exposing partial credentials)
 */
const hashApiKeyForLogging = (apiKey: string): string => {
  return createHash('sha256').update(apiKey).digest('hex').substring(0, 16);
};

/**
 * Middleware to authenticate API keys alongside JWT tokens
 * This middleware should be used after JWT auth middleware
 *
 * @param requiredScopes - When provided, the authenticated key must hold at
 *   least one of these scopes (OR / "any of" semantics) or the request is
 *   rejected with 403. Omitted -> no scope requirement (any valid key passes).
 * @param alsoRequiredScopes - When provided, the key must ALSO hold every one
 *   of these scopes (AND / "all of" semantics), independent of how
 *   requiredScopes resolves. No staging grace period - see decideScopeGate's
 *   doc comment (apiKeyScopeGate.ts).
 * @param options.recordUse - `false` for routes the app calls on its own (baseApi's
 *   `recordsActivity: false`): the key's `lastUsedAt` is not stamped and no USED event is
 *   counted. ApiKeyUsageLog still records the call, as it does every authenticated request.
 * @param options.grandfatherLegacyKeys - Admit legacy keys that miss `requiredScopes`
 *   (baseApi's `grandfatherLegacyKeys`); see LEGACY_API_KEY_WINDOW in apiKeyScopeGate.ts.
 * @param options.spendsCredits - The route bills credits (baseApi's `spendsCredits`), so a key narrowed to its
 *   non-spending scopes is refused here whatever scope it holds.
 */
export const apiKeyAuth = (
  requiredScopes?: ApiKeyScopeValue[],
  alsoRequiredScopes?: ApiKeyScopeValue[],
  {
    recordUse = true,
    grandfatherLegacyKeys = false,
    spendsCredits = false,
  }: { recordUse?: boolean; grandfatherLegacyKeys?: boolean; spendsCredits?: boolean } = {}
) => {
  return async (req: Request, res: Response, next: NextFunction) => {
    // If already authenticated via JWT, skip API key auth
    if (req.user) {
      return next();
    }

    // Accept every form the OpenAPI spec advertises: `x-api-key`, `Authorization:
    // ApiKey <key>`, AND `Authorization: Bearer b4m_<key>` (the canonical form).
    // Reuse extractApiKeyFromHeaders so this stays the single source of truth for
    // key extraction - a Bearer JWT (no b4m_ prefix) returns null here and falls
    // through to JWT auth. Previously only x-api-key/ApiKey were accepted, so every
    // documented Bearer sample 401'd.
    const apiKey = extractApiKeyFromHeaders(req.headers);

    if (!apiKey) {
      return next(); // Let it fall through to normal auth failure
    }

    try {
      const startTime = Date.now();
      const endpointPath = resolveRouteTemplate(req);

      const validation = await validateUserApiKey(apiKey, { db: { userApiKeys: userApiKeyRepository } }, { recordUse });

      if (!validation.isValid) {
        const failIp = getClientIp(req);
        req.logger?.warn(`API key validation failed: ${validation.reason}`, {
          keyHash: hashApiKeyForLogging(apiKey),
          productId: validation.productId,
          reason: validation.reason,
          ip: failIp,
          userAgent: req.headers['user-agent'],
        });
        if (validation.reason === 'not_found') await refuseIfSuspendedOwner(apiKey, req.logger);
        // The body stays generic; only the hosted MCP route words its refusal by reason (pages/api/mcp/index.ts).
        req.apiKeyFailureReason = validation.reason;
        if (validation.reason === 'not_found') await refuseIfExpiredMcpKey(apiKey, req.logger);
        throw new UnauthorizedError('Invalid API key');
      }

      // Set before the scope gate so its 403 carries it too: the one read of its own scopes open to every key,
      // confined ones included. The CLI's MCP server reads it (packages/cli/src/mcp/b4mApiClient.ts).
      res.setHeader(API_KEY_SCOPES_HEADER, (validation.scopes ?? []).join(','));

      // Check required scopes (OR / "any of" semantics): the key must hold at
      // least one of the required scopes. Matches the CLI verifyApiKey convention
      // (cli/auth.ts DEFAULT_COMPLETION_SCOPES) so a generate-or-chat key isn't
      // split across endpoints. A scope named in API_KEY_SCOPE_STAGING is still
      // rolling out, so its gate reports instead of rejecting - see apiKeyScopeGate.ts.
      // Runs even on a route that declares no scopes: a key confined to one
      // dedicated flow must not ride the scope-less default. Staging only bears on
      // gates a route actually declared, so it is parsed only when there is one.
      let staged = NO_STAGED_SCOPES;
      if (requiredScopes) {
        const parsed = parseStagedScopes(process.env[SCOPE_STAGING_ENV_VAR]);
        staged = parsed.staged;
        if (parsed.rejected.length > 0) {
          req.logger?.warn('Ignoring unstageable or unknown API key scopes in staging list', {
            envVar: SCOPE_STAGING_ENV_VAR,
            rejected: parsed.rejected,
          });
        }
      }
      const grandfathered = grandfatherLegacyKeys && isLegacyApiKey(validation.createdAt);
      const gate = decideScopeGate(requiredScopes, validation.scopes, staged, alsoRequiredScopes, {
        grandfathered,
        explicitScopeOnly: !!validation.oauthExchangeClientId || !!validation.explicitScopeOnly,
      });
      if (gate.outcome !== 'allow') {
        // A scope 403 fires before req.apiKeyInfo is set, so log from `validation`
        // (never the raw key) - otherwise the only trace is errorHandler's generic warn.
        // The staged line is also the re-mint backlog: every hit is a production key
        // that will start failing the day its scope leaves API_KEY_SCOPE_STAGING.
        const context = {
          keyHash: hashApiKeyForLogging(apiKey),
          keyId: validation.keyId,
          userId: validation.userId,
          heldScopes: validation.scopes,
          requiredScopes,
          alsoRequiredScopes,
          endpoint: endpointPath,
          ...(validation.oauthExchangeClientId ? { oauthClientId: validation.oauthExchangeClientId } : {}),
        };
        if (gate.outcome === 'stagedAllow') {
          req.logger?.warn('API key scope check missed but staged - allowing', context);
        } else if (gate.outcome === 'legacyAllow') {
          if (shouldLogLegacyPass(validation.keyId, endpointPath)) req.logger?.info(LEGACY_SCOPE_PASS_LOG, context);
        } else {
          req.logger?.warn('API key scope check failed', context);
          if (validation.oauthExchangeClientId) {
            recordSideAppRefusal({
              verified: true,
              clientId: validation.oauthExchangeClientId,
              stage: 'use',
              reason: 'insufficient_scope',
              status: 403,
              userId: validation.userId,
              keyId: validation.keyId,
              endpoint: endpointPath,
            });
          }
          throw new ForbiddenError(
            'Insufficient API key permissions',
            scopeForbiddenDetail(requiredScopes, alsoRequiredScopes)
          );
        }
      }

      const user = await User.findById(validation.userId);
      const blockReasons = user ? accountBlockReasons(user) : ['ownerNotFound'];
      if (blockReasons.length > 0) {
        req.logger?.warn('API key rejected: owner account blocked', {
          keyHash: hashApiKeyForLogging(apiKey),
          keyId: validation.keyId,
          userId: validation.userId,
          endpoint: endpointPath,
          blockReasons,
        });
      }
      if (!user) {
        throw new UnauthorizedError('User not found or banned');
      }
      // The same gate the JWT/CLI/WebSocket surfaces use, so the two cannot drift.
      assertAccountStateUsable(user);
      // Before withholdAdminRole, which then hides the role permissions too for a key without the admin scope.
      await resolveRoleAdminPermissions(user);

      // Must run before withholdAdminRole: admins bypass the paid-only switch.
      const accessTier = await resolveApiKeyAccessTier(
        user,
        {
          billingOwnerType: validation.billingOwnerType,
          organizationId: validation.organizationId,
          createdByUserId: validation.createdByUserId,
          oauthExchangeClientId: validation.oauthExchangeClientId,
          explicitScopeOnly: validation.explicitScopeOnly,
        },
        req
      );
      if (accessTier === 'none') {
        req.logger?.warn('API key rejected: apiKeyAccess setting denies this owner', {
          keyId: validation.keyId,
          userId: validation.userId,
          endpoint: endpointPath,
          ...(validation.oauthExchangeClientId ? { oauthClientId: validation.oauthExchangeClientId } : {}),
        });
        if (validation.oauthExchangeClientId) {
          recordSideAppRefusal({
            verified: true,
            clientId: validation.oauthExchangeClientId,
            stage: 'use',
            reason: 'subscription_required',
            status: 403,
            userId: validation.userId,
            keyId: validation.keyId,
            endpoint: endpointPath,
          });
        }
        throw new ForbiddenError(API_KEY_ACCESS_DENIED_MESSAGE, { upgrade_url: apiKeyUpgradeUrl() });
      }

      // Without paid standing an MCP key keeps only its non-spending scopes, at a private ceiling, so a key minted
      // before a downgrade stops spending on its next request. Everything downstream (route handlers, MCP tools,
      // publish ceilings) reads the narrowed grant from req.apiKeyInfo.
      let keyScopes = validation.scopes ?? [];
      let keyExposureCeiling = validation.exposureCeiling;
      if (accessTier === 'nonSpending') {
        const narrowed = narrowKeyToNonSpending(keyScopes);
        res.setHeader(API_KEY_SCOPES_HEADER, narrowed.scopes.join(','));
        if (
          decideScopeGate(requiredScopes, narrowed.scopes, staged, alsoRequiredScopes, { explicitScopeOnly: true })
            .outcome !== 'allow'
        ) {
          const routeScopes = [...(requiredScopes ?? []), ...(alsoRequiredScopes ?? [])];
          const refusedScopes = narrowed.paidScopes.filter(scope => routeScopes.includes(scope));
          req.logger?.warn('API key rejected: scope requires paid standing', {
            keyId: validation.keyId,
            userId: validation.userId,
            endpoint: endpointPath,
            paidScopes: narrowed.paidScopes,
          });
          throw paidScopesRefusal(refusedScopes.length > 0 ? refusedScopes : narrowed.paidScopes);
        }
        if (spendsCredits) {
          req.logger?.warn('API key rejected: billed route requires paid standing', {
            keyId: validation.keyId,
            userId: validation.userId,
            endpoint: endpointPath,
          });
          throw billedRouteRefusal();
        }
        keyScopes = narrowed.scopes;
        keyExposureCeiling = narrowed.exposureCeiling;
      }

      // Subscription trust uses the authenticated owner through the request memo. An API key has no
      // auth session, so no session client either (the exchange client lives on apiKeyInfo).
      req.user = Object.assign(user, { clientId: null });

      // Judged before the admin role is withheld: trust is about the account, not the key's
      // authority, so an admin's key without the admin scope is still an admin-owned key.
      const { rateLimit, ownerUntrusted, unpaidAccountLimits, unpaidDailyLimit } = await resolveUntrustedKeyLimits(
        user,
        {
          rateLimit: validation.rateLimit!,
          billingOwnerType: validation.billingOwnerType,
          oauthExchangeClientId: validation.oauthExchangeClientId,
        },
        req
      );

      // Admin authority over an API key comes from the key's scope, not from who minted it. A narrow admin scope
      // (email-campaigns:write) passes through only its own permission, and only when the owner holds it.
      if (!apiKeyGrantsAdmin(keyScopes)) withholdAdminRoleExcept(user, adminPermissionsForKeyScopes(keyScopes));

      // An org-owned key reads org-shared content only through its own grants, resolved live here
      // and attached before the ability below is built from this user (orgApiKeyReach.ts).
      if (
        validation.orgOwnedGrants &&
        validation.organizationId &&
        isOrgServiceAccountOf(user, validation.organizationId)
      ) {
        attachOrgApiKeyReach(user, await resolveOrgApiKeyReach(validation.organizationId, validation.orgOwnedGrants));
      }

      req.apiKeyInfo = {
        keyId: validation.keyId!,
        userId: validation.userId,
        scopes: keyScopes,
        rateLimit,
        ownerUntrusted,
        unpaidAccountLimits,
        unpaidDailyLimit,
        expiresAt: validation.expiresAt,
        productId: validation.productId,
        billingOwnerType: validation.billingOwnerType,
        organizationId: validation.organizationId,
        preauthorizedLakeIds: validation.preauthorizedLakeIds,
        createdAt: validation.createdAt,
        oauthExchangeClientId: validation.oauthExchangeClientId,
        explicitScopeOnly: validation.explicitScopeOnly,
        exposureCeiling: keyExposureCeiling,
        payerStanding: validation.payerStanding,
      };

      // Create CASL ability for the user
      req.ability = ability(user);

      // Resolve client IP via the shared util. It walks the canonical CDN
      // headers (cf-connecting-ip, true-client-ip, x-real-ip, ...) in priority
      // order and filters private/reserved ranges, so a spoofed leftmost
      // x-forwarded-for value can no longer poison the IP we record. This
      // ipAddress feeds anomaly-detection baselines and new-IP alerts via
      // req._apiKeyUsageInfo, so trusting the raw header here was a
      // detection-evasion vector.
      const ipAddress = getClientIp(req);

      // Log API key usage to analytics (fire and forget). Ingest keys are machine telemetry at
      // thousands of POSTs per hour, not user activity; ApiKeyUsageLog below still records them.
      // Note: keyPrefix is named for type compatibility but contains a hash for security
      if (recordUse && !validation.scopes?.includes(ApiKeyScope.OVERWATCH_INGEST_WRITE)) {
        const responseTime = Date.now() - startTime;
        logEvent(
          {
            userId: validation.userId,
            type: UserApiKeyEvents.USED,
            metadata: {
              keyId: validation.keyId!,
              keyPrefix: hashApiKeyForLogging(apiKey), // Hash instead of prefix for security
              endpoint: endpointPath,
              method: req.method,
              responseTime,
              statusCode: 200, // Will be updated by response middleware if needed
            },
          },
          { ability: req.ability }
        ).catch(err => {
          req.logger?.warn('Failed to log API key usage to analytics', err);
        });
      }

      // Store API key info for detailed logging after response
      const userId = validation.userId ?? user?.id;
      if (!userId) {
        throw new UnauthorizedError('API key validation missing user id');
      }

      const usageInfo: Express.ApiKeyUsageInfo = {
        keyId: validation.keyId!,
        userId,
        ipAddress,
        endpoint: endpointPath,
        method: req.method,
        startTime,
        // The endpoint filters reflect the calling client (User-Agent) and the key's
        // billing owner. Some routes stamp UsageEvent.source differently, so the
        // credit sections can disagree with this view.
        source: resolveApiCompletionSource(flattenHeaders(req.headers)),
        mcpClient: resolveRequestMcpClient(req),
        ownerType: resolveApiKeyOwnerType(validation),
        ...exchangeAttribution(validation),
      };
      req._apiKeyUsageInfo = usageInfo;

      // Log usage when response finishes (works for both res.json() and res.send())
      // Using 'finish' event ensures statusCode is set and response is complete
      res.once('finish', () => {
        const statusCode = res.statusCode || 200;
        const finalResponseTime = Date.now() - usageInfo.startTime;

        req.logger?.info('API key response finished, logging usage', {
          keyId: usageInfo.keyId,
          userId: usageInfo.userId,
          endpoint: usageInfo.endpoint,
          statusCode,
          responseTime: finalResponseTime,
        });

        // Log detailed API key usage (fire and forget)
        ApiKeyUsageManager.logUsage({
          keyId: usageInfo.keyId,
          userId: usageInfo.userId,
          ipAddress: usageInfo.ipAddress,
          endpoint: usageInfo.endpoint,
          method: usageInfo.method,
          responseTime: finalResponseTime,
          statusCode,
          source: usageInfo.source,
          mcpClient: usageInfo.mcpClient,
          ownerType: usageInfo.ownerType,
          oauthClientId: usageInfo.oauthClientId,
          payerStanding: usageInfo.payerStanding,
          // Read at finish: the hosted MCP route sets it while handling.
          mcpTool: req.mcpTool,
          mcpOutcome: req.mcpOutcome,
          mcpErrorCause: req.mcpErrorCause,
          mcpPage: req.mcpPage,
          logger: req.logger,
        }).catch(err => {
          req.logger?.warn('Failed to log detailed API key usage', err);
        });
      });

      req.logger?.info(`API key authenticated user: ${user.id}`, {
        keyId: validation.keyId,
        scopes: keyScopes,
        endpoint: endpointPath,
      });

      next();
    } catch (error) {
      if (error instanceof UnauthorizedError || error instanceof ForbiddenError) {
        // Prefix validation misses expired keys; the full-secret fallback supplies the typed verdict.
        if (error instanceof UnauthorizedError && error.additionalInfo?.errorCode === API_KEY_EXPIRED_ERROR_CODE) {
          req.apiKeyFailureReason = 'expired';
        }
        throw error;
      }

      // Every credential miss above throws Unauthorized/Forbidden, so anything else is our fault.
      // A 401 here would tell a machine client its key is bad and stop it retrying an infra blip.
      // warn: errorHandler logs the resulting 5xx at error, which is the one line that should alarm.
      req.logger?.warn('API key authentication error', error);
      throw toApiKeyAuthError(error);
    }
  };
};

/**
 * Helper function to check if request was authenticated via API key
 */
export const isApiKeyAuth = (req: Request): boolean => {
  return !!req.apiKeyInfo;
};

/**
 * Helper function to get API key scopes from request
 */
export const getApiKeyScopes = (req: Request): ApiKeyScopeValue[] => {
  return req.apiKeyInfo?.scopes || [];
};
