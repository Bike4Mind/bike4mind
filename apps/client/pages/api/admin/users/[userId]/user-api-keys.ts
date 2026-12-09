import * as userApiKeyService from '@bike4mind/services/userApiKeyService';
import { apiKeyUsageLogRepository, userApiKeyRepository } from '@bike4mind/database/auth';
import { userRepository } from '@bike4mind/database';
import { asyncHandler } from '@server/middlewares/asyncHandler';
import {
  adminUserApiKeysResponseSchema,
  ApiKeyScope,
  type IUserApiKey,
  type IUserApiKeyDocument,
} from '@bike4mind/common';
import { respond } from '@server/utils/respond';
import { adminApi } from '@server/middlewares/adminApi';
import { BadRequestError, NotFoundError } from '@bike4mind/utils';
import { getApiKeyRateLimitUsage, type RateLimitUsage } from '@bike4mind/server-utils/utils/apiKeyRateLimitCheck';
import { describeApiKeyAccess } from '@bike4mind/server-utils/utils/apiKeyAccessGate';

// Hydrated docs only emit schema paths (and drop the key hashes) through toJSON.
function serializeKey(key: IUserApiKeyDocument): IUserApiKey {
  return (key as IUserApiKeyDocument & { toJSON: () => IUserApiKey }).toJSON();
}

/**
 * GET /api/admin/users/[userId]/user-api-keys
 *
 * Admin list (support:read) of the API keys a user owns (docs whose userId is the
 * target user - this includes org-billed keys the user minted, but not org
 * keys minted by someone else). All statuses are returned so support can see
 * disabled and expired keys too.
 *
 * liveUsage carries each key's current rate-limit counters read from the
 * cache - the usage.* fields on the key doc itself are not maintained. A key
 * whose counter sits at its limit is wedged; the per-key reset endpoint
 * (/api/admin/user-api-keys/[id]/reset-rate-limit) clears it.
 *
 * moderationExceptions holds the exception of each key that has one (withheld from the key docs themselves).
 *
 * requests is each key's request count over the last 24 hours and 7 days from the usage log (one
 * aggregation; a key with no requests is absent), and access explains whether the paid-subscription
 * switch lets this user mint and use personal keys.
 *
 * The secret fields are withheld by adminUserApiKeysResponseSchema and, as a second
 * layer, by UserApiKeyModel's toJSON transform, so the docs must stay hydrated - do not
 * switch this path to .lean().
 */
const handler = adminApi({ requiredScopes: [ApiKeyScope.ADMIN], adminPermissions: { GET: 'support:read' } }).get(
  asyncHandler(async (req, res) => {
    const { userId } = req.query as { userId?: string | string[] };
    if (typeof userId !== 'string' || !userId) {
      throw new BadRequestError('Invalid user ID');
    }

    const targetUser = await userRepository.findById(userId);
    if (!targetUser) {
      throw new NotFoundError('User not found');
    }

    const apiKeys = await userApiKeyService.listUserApiKeys(
      userId,
      { db: { userApiKeys: userApiKeyRepository } },
      { includeDisabled: true }
    );

    const [usageEntries, exceptionEntries, requests, access] = await Promise.all([
      Promise.all(apiKeys.map(async key => [key.id, await getApiKeyRateLimitUsage(key.id)] as const)),
      Promise.all(
        apiKeys.map(async key => [key.id, await userApiKeyRepository.findModerationException(key.id)] as const)
      ),
      apiKeyUsageLogRepository.countRequestsByKeyWindows(targetUser.id, new Date()),
      describeApiKeyAccess(targetUser),
    ]);
    const liveUsage: Record<string, RateLimitUsage> = Object.fromEntries(usageEntries);
    const moderationExceptions = Object.fromEntries(
      exceptionEntries.flatMap(([id, found]) => {
        if (!found) return [];
        const { categories, reason, setAt } = found.moderationException;
        return [[id, { categories, reason, setAt }]];
      })
    );

    return respond(res, adminUserApiKeysResponseSchema, {
      apiKeys: apiKeys.map(serializeKey),
      liveUsage,
      requests,
      access,
      moderationExceptions,
    });
  })
);

export const config = {
  api: {
    externalResolver: true,
  },
};

export default handler;
