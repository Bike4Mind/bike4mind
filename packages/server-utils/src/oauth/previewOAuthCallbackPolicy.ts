import { z } from 'zod';
import {
  PreviewOAuthCallbackClientIdSchema,
  PreviewOAuthPrNumberSchema,
  oauthRedirectUriSchema,
} from '@bike4mind/common';

export type PreviewOAuthCallbackPolicy = Readonly<{
  clientId: string;
  ownerUserId: string;
  hostPrefix: string;
  hostSuffix: string;
  callbackPath: string;
}>;

const policySchema = z
  .object({
    clientId: PreviewOAuthCallbackClientIdSchema,
    ownerUserId: z.string().regex(/^[0-9a-f]{24}$/),
    hostPrefix: z
      .string()
      .min(2)
      .max(51)
      .regex(/^[a-z0-9][a-z0-9-]*-$/),
    hostSuffix: z
      .string()
      .max(190)
      .regex(/^\.(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/),
    callbackPath: z
      .string()
      .max(512)
      .regex(/^\/[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+)*$/),
  })
  .strict();

const policiesSchema = z
  .object({ version: z.literal(1), enabled: z.boolean(), clients: z.array(policySchema).length(1) })
  .strict();

export function resolvePreviewOAuthCallbackPolicy(
  raw: string | undefined,
  stage: string
): PreviewOAuthCallbackPolicy | null {
  if (stage !== 'staging' || !raw || raw.length > 4096) return null;
  try {
    const parsed = policiesSchema.safeParse(JSON.parse(raw));
    if (!parsed.success || !parsed.data.enabled) return null;
    const policy = parsed.data.clients[0];
    buildPreviewOAuthCallbackUri(policy, '999999999999');
    return Object.freeze(policy);
  } catch {
    return null;
  }
}

export function buildPreviewOAuthCallbackUri(policy: PreviewOAuthCallbackPolicy, prNumber: string): string {
  if (!policySchema.safeParse(policy).success || !PreviewOAuthPrNumberSchema.safeParse(prNumber).success) {
    throw new Error('Invalid preview OAuth callback policy or PR number');
  }
  const uri = `https://${policy.hostPrefix}${prNumber}${policy.hostSuffix}${policy.callbackPath}`;
  if (!oauthRedirectUriSchema.safeParse(uri).success) {
    throw new Error('Invalid preview OAuth callback URI');
  }
  return uri;
}
