import { ApiKeyScope, CreditHolderType, PreviewOAuthCallbackClientIdSchema } from '@bike4mind/common';

export function isCoherentCallbackKey(key: {
  scopes?: readonly string[];
  oauthCallbackClientId?: string;
  expiresAt?: Date;
  billingOwnerType?: string;
  organizationId?: string;
  productId?: string;
  productName?: string;
  agentId?: string;
  allowedOrigins?: readonly string[];
  identifiedClientIds?: readonly string[];
  branding?: unknown;
  spendCap?: number;
  preauthorizedLakeIds?: readonly string[];
  metadata?: { createdFrom?: string; oauthClientId?: string };
}): boolean {
  const callbackScope = key.scopes?.includes(ApiKeyScope.OAUTH_CALLBACKS_WRITE);
  if (!callbackScope && key.oauthCallbackClientId === undefined) return true;
  return !!(
    callbackScope &&
    key.scopes?.length === 1 &&
    PreviewOAuthCallbackClientIdSchema.safeParse(key.oauthCallbackClientId).success &&
    key.expiresAt instanceof Date &&
    Number.isFinite(key.expiresAt.getTime()) &&
    key.expiresAt.getTime() > Date.now() &&
    key.billingOwnerType === CreditHolderType.User &&
    key.organizationId === undefined &&
    key.productId === undefined &&
    key.productName === undefined &&
    key.agentId === undefined &&
    key.allowedOrigins === undefined &&
    key.identifiedClientIds === undefined &&
    key.branding === undefined &&
    key.spendCap === undefined &&
    key.preauthorizedLakeIds === undefined &&
    key.metadata?.createdFrom !== 'oauth-exchange' &&
    key.metadata?.oauthClientId === undefined
  );
}
