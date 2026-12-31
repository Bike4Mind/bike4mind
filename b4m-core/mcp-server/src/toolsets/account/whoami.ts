import { API_KEY_EXPOSURE_CEILINGS, ApiKeyScope, MeResponseSchema, ME_TIERS } from '@bike4mind/common';
import { z } from 'zod';
import type { ToolContext } from '../../context';
import { rateLimitMessage } from '../../rateLimit';
import { hiddenTools } from '../../register';
import { envelope, ok, UNTRUSTED_NOTE } from '../../results';
import { defineTool } from '../../tool';
import { OPT_IN_TOOLSETS, TOOLSETS } from '../../toolsets';
import type { TransportResponse } from '../../transport/types';

const credentialSchema = z.object({
  kind: z.enum(['stdio', 'http']),
  scopes: z.array(z.string()).nullable().describe('null when the server does not know the scopes (stdio).'),
  exposure_ceiling: z
    .enum(API_KEY_EXPOSURE_CEILINGS)
    .nullable()
    .describe('null when no ceiling is supplied: uncapped for hosted credentials, possibly unknown in stdio.'),
  expires_at: z
    .string()
    .nullable()
    .optional()
    .describe('ISO 8601; null when the key never expires, absent when unknown.'),
  hidden_tools: z
    .array(z.object({ name: z.string(), toolset: z.string(), scope: z.string() }))
    .describe('Tools in the enabled toolsets this key cannot see, with the scope each needs.'),
  available_toolsets: z
    .array(z.object({ id: z.string(), description: z.string() }))
    .describe(
      'Opt-in toolsets not enabled on this connection. Hosted: add them to the endpoint URL, e.g. ' +
        '?toolsets=default,files. Stdio: pass --toolsets.'
    ),
});

const accountSchema = z.object({
  id: z.string(),
  untrusted_name: z.string(),
  tier: z.enum(ME_TIERS),
  subscription: z
    .object({ plan_name: z.string(), interval: z.string(), current_period_ends_at: z.string() })
    .nullable(),
  credits: z.object({
    balance: z.number(),
    monthly_allowance: z.number().nullable(),
    expiring: z.array(z.object({ amount: z.number(), expires_at: z.string() })),
  }),
  entitlements: z.array(z.string()),
});

function credential(ctx: ToolContext): z.infer<typeof credentialSchema> {
  return {
    kind: ctx.kind,
    scopes: ctx.scopes === 'all' ? null : [...ctx.scopes],
    exposure_ceiling: ctx.exposureCeiling ?? null,
    ...(ctx.credentialExpiresAt === undefined ? {} : { expires_at: ctx.credentialExpiresAt }),
    hidden_tools: hiddenTools(ctx).map(t => ({ name: t.name, toolset: t.toolset, scope: t.scope ?? '' })),
    available_toolsets: OPT_IN_TOOLSETS.filter(id => !ctx.toolsets.has(id)).map(id => ({
      id,
      description: TOOLSETS[id].description,
    })),
  };
}

const unavailable = (res: TransportResponse) =>
  res.status === 429
    ? `Account lookup was refused. ${rateLimitMessage(res)}`
    : `Account lookup failed with HTTP ${res.status}; the credential details above are still accurate.`;

async function account(
  ctx: ToolContext
): Promise<{ account: z.infer<typeof accountSchema> | null; account_unavailable: string | null }> {
  if (ctx.scopes !== 'all' && !ctx.scopes.includes(ApiKeyScope.ME_READ)) {
    return {
      account: null,
      account_unavailable: `This key lacks ${ApiKeyScope.ME_READ}; add it on the API Keys page to see account, plan and credits.`,
    };
  }
  let res;
  try {
    res = await ctx.transport.call('getMe');
  } catch (error) {
    return {
      account: null,
      account_unavailable: `Account lookup failed: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  if (res.status !== 200) return { account: null, account_unavailable: unavailable(res) };
  const me = MeResponseSchema.safeParse(res.json);
  if (!me.success) return { account: null, account_unavailable: 'Account lookup returned an unexpected shape.' };
  const { id, name, tier, subscription, credits, entitlements } = me.data;
  return {
    account: {
      id,
      untrusted_name: name,
      tier,
      subscription: subscription && {
        plan_name: subscription.plan_name,
        interval: subscription.interval,
        current_period_ends_at: subscription.current_period_ends_at,
      },
      credits: {
        balance: credits.balance,
        monthly_allowance: credits.monthly_allowance ?? null,
        expiring: credits.expiring ?? [],
      },
      entitlements,
    },
    account_unavailable: null,
  };
}

export const whoami = defineTool({
  name: 'whoami',
  title: 'Who am I',
  description:
    "Shows this credential's scopes, exposure ceiling and expiry, lists the tools hidden from it with the scope " +
    `each needs, and names the opt-in toolsets this connection has not enabled. With ${ApiKeyScope.ME_READ} it also returns the account, plan and credit balance. ${UNTRUSTED_NOTE}`,
  toolset: 'account',
  // Listed for every key: the handler checks me:read itself so a key without it still learns what it is missing.
  scope: null,
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  inputSchema: {},
  outputSchema: envelope(
    z.object({
      credential: credentialSchema,
      account: accountSchema.nullable(),
      account_unavailable: z.string().nullable().describe('Why account is null.'),
    })
  ),
  async handler(_args, ctx) {
    return ok({ credential: credential(ctx), ...(await account(ctx)) });
  },
});
