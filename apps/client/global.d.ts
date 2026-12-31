import { Ability } from '@bike4mind/server-utils/auth/ability';
import {
  ApiKeyBillingOwnerType,
  ApiKeyCompletionSource,
  ApiKeyExposureCeiling,
  ApiKeyScopeValue,
  IUserApiKeyRateLimit,
  IUserDocument,
  McpCallOutcome,
  McpErrorCause,
  OAuthClientUnpaidAccountLimits,
  PayerStanding,
} from '@bike4mind/common';
import { Logger } from '@bike4mind/observability';
import type { EntitlementKey } from '@bike4mind/server-utils/lib/entitlements/types';
import type { UnpaidDailyLimit } from '@bike4mind/server-utils/utils/unpaidDailyLimit';

declare global {
  namespace Express {
    interface User extends IUserDocument {}

    interface ApiKeyInfo {
      keyId: string;
      /** Owner of the key; recorded on scope refusals. */
      userId?: string;
      scopes: ApiKeyScopeValue[];
      rateLimit: IUserApiKeyRateLimit;
      /** Owner trust before API key scopes can withhold the admin role. */
      ownerUntrusted?: boolean;
      /** The minting OAuth client's limits for unpaid owners; replaces the global untrusted limits. */
      unpaidAccountLimits?: OAuthClientUnpaidAccountLimits;
      /** Set when the unpaid-account limit is this key's daily limit, so its refusal can say how to lift it. */
      unpaidDailyLimit?: UnpaidDailyLimit;
      expiresAt?: Date;
      /** Overwatch product this key is bound to. Set only for OVERWATCH_INGEST_WRITE keys. */
      productId?: string;
      /** Billing target. Organization -> usage bills `organizationId`'s credit pool. */
      billingOwnerType?: ApiKeyBillingOwnerType;
      /** Organization the key bills, present iff billingOwnerType is Organization. */
      organizationId?: string;
      /**
       * Lake ids this key is bound to for the manage-but-not-member session admission
       * (`preauthorizedLakeIds` on a session). Admin-minted only. A request from this key that
       * names a `preauthorizedLakeIds` id outside this set is refused at session-create, even when
       * the underlying user could otherwise manage that lake.
       */
      preauthorizedLakeIds?: string[];
      /** When the key was minted; decides legacy status for grandfathered scope checks. */
      createdAt?: Date;
      /** OAuth client that minted this key, present only for a federated exchange key. */
      oauthExchangeClientId?: string;
      /** An MCP key: admitted only on routes naming a scope it holds. */
      explicitScopeOnly?: boolean;
      /** Widest audience the key may publish or share to before the owner must confirm (MCP keys). */
      exposureCeiling?: ApiKeyExposureCeiling;
      /** 'connector' for an MCP connector grant (connectorGrantAuth); absent for a UserApiKey. */
      credentialKind?: 'connector';
      /**
       * A connector grant whose account lacks paid standing, or whose client registration is unverified, so its paid
       * scopes were narrowed away.
       */
      nonSpending?: true;
      /** The exchange key owner's paid standing at mint; absent when the mint could not read it. */
      payerStanding?: PayerStanding;
    }

    interface ApiKeyUsageInfo {
      keyId: string;
      userId: string;
      ipAddress: string;
      endpoint: string;
      method: string;
      startTime: number;
      source: ApiKeyCompletionSource;
      mcpClient?: string;
      ownerType: ApiKeyBillingOwnerType;
      oauthClientId?: string;
      payerStanding?: PayerStanding;
    }

    interface Request {
      baseUrl: string;
      logger: Logger;
      /** Correlation ID for this request, echoed back as the X-Request-ID header. */
      requestId: string;
      /**
       * When this request arrived, stamped by the FIRST `baseApi` middleware. The instant to hand the
       * crypto-shred fence as `startedAt`: a handler-local `new Date()` is taken after connectDB and
       * auth have awaited, and a purge landing in that gap would lift its own tombstone.
       */
      receivedAt: Date;
      /**
       * The authenticated user, plus the transient auth claims `verifyJwtPayload` attaches from
       * the access-token JWT (never persisted on the document): `sid` (session id, for per-device
       * logout), `mfaPending`, `impersonatedBy`, and `oauthGrant` (present ONLY for a relying-party
       * `kind:'oauth'` access token - the marker oauthRouteGate/admitsOptionalAuthUser default-deny
       * on). All optional - API-key auth sets `user` without them (it sets only `clientId: null`),
       * and legacy/mfaPending tokens omit `sid`.
       *
       * `clientId` is the OAuth client the auth session was issued to (e.g. the Desktop app or a
       * headless host), read from the server-side session row. `null` means no known client: API-key
       * auth, a sid-less token, or a session issued without one. Treat anything but a string as unknown.
       */
      user: IUserDocument & {
        sid?: string;
        clientId?: string | null;
        mfaPending?: boolean;
        impersonatedBy?: string;
        oauthGrant?: { clientId: string; scopes: string[]; aud?: string | string[] };
      };
      ability?: Ability;
      /**
       * Per-request memoized entitlement keys (Quest 3). Set ONLY by
       * `getRequestEntitlements` (`@server/entitlements`) — never parsed from
       * the request body/query — mirroring the `req.ability` cache.
       */
      entitlements?: EntitlementKey[];
      apiKeyInfo?: ApiKeyInfo;
      _apiKeyUsageInfo?: ApiKeyUsageInfo;
      /** Why apiKeyAuth refused the presented key (`expired`, `not_found`, ...); read by the hosted MCP route's refusals. */
      apiKeyFailureReason?: string;
      /** The MCP tool a hosted `tools/call` ran, logged on ApiKeyUsageLog so latency groups per tool. */
      mcpTool?: string;
      /** How that hosted MCP call ended, why it failed, and the page it acted on; logged with mcpTool. */
      mcpOutcome?: McpCallOutcome;
      mcpErrorCause?: McpErrorCause;
      mcpPage?: string;
      locals?: {
        params?: Record<string, string | undefined>;
      };
      /**
       * Mongo connect duration (ms) for this request. Set ONLY by the connectDB
       * middleware in `baseApi` and read by the req-timing middleware. (#9148 benchmarking)
       */
      __connectMs?: number;
    }
  }
}

export {};
