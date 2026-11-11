import type { Request } from 'express';
import { ApiKeyScope, CreditHolderType, ForbiddenError, PreviewOAuthPrNumberSchema } from '@bike4mind/common';
import { userService } from '@bike4mind/services';
import { persistedIsAdmin } from '@bike4mind/server-utils/auth/apiKeyAdminScope';
import {
  buildPreviewOAuthCallbackUri,
  type PreviewOAuthCallbackPolicy,
} from '@bike4mind/server-utils/oauth/previewOAuthCallbackPolicy';

export function authorizePreviewOAuthCallback(
  req: Pick<Request, 'user' | 'apiKeyInfo'>,
  policy: PreviewOAuthCallbackPolicy | null,
  prNumber: string
): Readonly<{ clientId: string; callbackUri: string; prNumber: string }> {
  const { user, apiKeyInfo: key } = req;
  if (
    !policy ||
    !user ||
    !key ||
    typeof key.keyId !== 'string' ||
    !key.keyId ||
    !Array.isArray(key.scopes) ||
    key.scopes?.length !== 1 ||
    key.scopes[0] !== ApiKeyScope.OAUTH_CALLBACKS_WRITE ||
    key.oauthCallbackClientId !== policy.clientId ||
    key.billingOwnerType !== CreditHolderType.User ||
    !(key.expiresAt instanceof Date) ||
    !Number.isFinite(key.expiresAt.getTime()) ||
    key.expiresAt.getTime() <= Date.now() ||
    [
      'organizationId',
      'productId',
      'productName',
      'agentId',
      'allowedOrigins',
      'identifiedClientIds',
      'branding',
      'spendCap',
      'preauthorizedLakeIds',
      'metadata',
    ].some(field => Reflect.get(key, field) !== undefined) ||
    user.id !== policy.ownerUserId ||
    !persistedIsAdmin(user) ||
    user.impersonatedBy ||
    user.oauthGrant ||
    userService.accountBlockReasons(user).length ||
    !PreviewOAuthPrNumberSchema.safeParse(prNumber).success
  ) {
    throw new ForbiddenError('Callback capability denied');
  }
  return Object.freeze({
    clientId: policy.clientId,
    prNumber,
    callbackUri: buildPreviewOAuthCallbackUri(policy, prNumber),
  });
}
