import { defineEndpoint } from '../defineEndpoint';
import { EXAMPLE_USER_ID } from '../exampleIds';
import { ApiKeyScope } from '../../types/entities/UserApiKeyTypes';
import { MeResponseSchema } from '../../schemas/me';
import { ApiErrorSchema } from '../../schemas/chat';

/**
 * The caller's own identity and commercial state.
 *
 * Exists because an app built on B4M had no supported way to ask whether its user
 * can afford the next call: balance and entitlements were reachable only from
 * uncontracted internal routes, and tier was not exposed at all. The nearest thing
 * integrators reached for, `/api/identify`, returns the whole user document AND
 * issues a browser session as a side effect - which is why this is a new endpoint
 * rather than a contract wrapped around that one.
 *
 * Purely additive: the internal `/api/credits/balance` and `/api/entitlements`
 * routes keep serving the SPA unchanged.
 */
export const getMeContract = defineEndpoint({
  method: 'get',
  path: '/api/v1/me',
  operationId: 'getMe',
  summary: 'Get the authenticated caller',
  description:
    'Returns the authenticated caller: stable id, display name, plan tier, personal credit balance, ' +
    'and entitlement keys. The subject is always the credential holder - this endpoint accepts no ' +
    'user id, owner id, or impersonation parameter of any kind, so a key can only ever read its own ' +
    "owner. `credits.balance` is the caller's personal ledger; a call billed to an organization draws " +
    'on a pool this number does not describe. `credits.monthly_allowance` totals monthly personal plan grants, ' +
    'including custom grants; it is null when unavailable and may be omitted by older servers. ' +
    '`credits.expiring` lists the part of the personal balance due to expire, soonest first. Each ' +
    "`amount` is what remains of that grant once the balance has fallen below the grants' total: " +
    'credits no entry covers are spent first and do not expire. It may be omitted by older servers. ' +
    'Gate on `tier != "free"` for "does this caller hold a paid plan (own or org seat)" and ' +
    'on `subscription.price_id` for which product - the `basic`/`pro` rungs come from an internal plan ' +
    "ladder and do not track a plan's marketing name. An org seat (a Team plan held by the caller's " +
    "organization) confers that org plan's tier and `subscription`, even when the caller pays nothing " +
    'personally, so `tier != "free"` does not by itself mean the caller is billed. Responses are never ' +
    'cacheable. `is_admin` is sent to a JWT caller only and never to an API key. Authenticate with an API key ' +
    '(`b4m_live_`) carrying `me:read`, or a JWT.',
  tags: ['Account'],
  auth: 'apiKeyOrJwt',
  scopes: [ApiKeyScope.ME_READ],
  emitsRateLimitHeaders: true,
  responses: {
    200: {
      description: 'The caller, their tier, their personal credit balance, and their entitlement keys.',
      schema: MeResponseSchema,
      example: {
        id: EXAMPLE_USER_ID,
        name: 'Ada Lovelace',
        tier: 'basic',
        subscription: {
          plan_name: 'Professional',
          price_id: 'price_123',
          interval: 'monthly',
          current_period_ends_at: '2026-10-18T00:00:00.000Z',
        },
        credits: {
          balance: 31667,
          monthly_allowance: 50000,
          expiring: [
            { amount: 12000, expires_at: '2026-10-02T00:00:00.000Z' },
            { amount: 19667, expires_at: '2027-01-16T00:00:00.000Z' },
          ],
        },
        entitlements: ['base'],
      },
    },
    429: { description: 'Per-user rate limit exceeded.', schema: ApiErrorSchema },
  },
  codeSample: {
    authToken: 'b4m_live_<key>',
    streaming: false,
    body: {},
  },
});
