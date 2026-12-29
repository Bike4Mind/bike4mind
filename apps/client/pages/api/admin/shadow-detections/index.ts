import {
  ApiKeyScope,
  SHADOW_DETECTION_LIST_LIMIT,
  shadowDetectionListQuerySchema,
  shadowDetectionListSchema,
} from '@bike4mind/common';
import { shadowDetectionRepository, usageEventRepository, userRepository } from '@bike4mind/database';
import { userApiKeyRepository } from '@bike4mind/database/auth';
import { SubscriptionOwnerType } from '@bike4mind/server-utils/lib/subscriptions/types';
import { rateLimit } from '@bike4mind/server-utils/middlewares/rateLimit';
import { subscriptionRepository } from '@bike4mind/server-utils/models/Subscription';
import { BadRequestError } from '@bike4mind/server-utils/utils/errors';
import { loadCaseBriefs, type CaseBriefs } from '@bike4mind/server-utils/security/detectionCaseBrief/loadCaseBriefs';
import { spendingSinceDetection } from '@bike4mind/server-utils/security/detectionCaseBrief/spendingSinceDetection';
import { asyncHandler } from '@server/middlewares/asyncHandler';
import { adminApi } from '@server/middlewares/adminApi';
import { findDetectionAccountActivity } from '@server/admin/detectionAccountActivity';
import { findDetectionAccountPaid } from '@server/admin/detectionAccountPaid';
import { respond } from '@server/utils/respond';

const ONE_MINUTE_MS = 60_000;
export const SHADOW_DETECTIONS_RATE_LIMIT = 60;

/**
 * The admin Detections page: what the abuse detectors would have done (shadow detections), newest
 * first, with per-detector, per-policy verdict counts, the current state and API key and grant activity
 * of the accounts they name and whether each ever paid, the credits charged since each unreviewed
 * detection, the current non-API usage of the accounts on fast-key farming detections, and a
 * deterministic case brief per detection. A failed brief, activity, paid or usage read leaves that part
 * out, not the page; a failed spending read returns null so the page can say it is unknown.
 * Read-only; grading is POST ./verdict (one) or ./bulk-verdict (several).
 */
const handler = adminApi({
  auth: 'jwtOnly',
  requiredScopes: [ApiKeyScope.ADMIN],
  adminPermissions: { GET: 'support:read' },
})
  .use(rateLimit({ limit: SHADOW_DETECTIONS_RATE_LIMIT, windowMs: ONE_MINUTE_MS, bucket: 'admin-shadow-detections' }))
  .get(
    asyncHandler(async (req, res) => {
      const parsed = shadowDetectionListQuerySchema.safeParse(req.query);
      if (!parsed.success) throw new BadRequestError('Unknown detector or verdict filter');
      const [{ data, truncated }, summary] = await Promise.all([
        shadowDetectionRepository.list({ ...parsed.data, limit: SHADOW_DETECTION_LIST_LIMIT }),
        shadowDetectionRepository.summarize(),
      ]);
      const { accounts, burstPeers, reviewers } = await shadowDetectionRepository.listContext(data);
      const activityRead = findDetectionAccountActivity(
        accounts.map(account => account.userId),
        {
          lastApiKeyUseByUserIds: ids => userApiKeyRepository.lastUsedAtByUserIds(ids),
          signupGrantReceivedByIds: ids => userRepository.signupGrantReceivedByIds(ids),
        }
      ).catch((error: unknown) => {
        req.logger.warn('Detection account activity could not be read; listing without it', {
          errorName: error instanceof Error ? error.name : typeof error,
        });
        return [];
      });
      const paidRead = findDetectionAccountPaid(
        accounts.map(account => account.userId),
        {
          creditPurchaseStampsByIds: ids => userRepository.findCreditPurchaseStamps(ids),
          billedSubscriberIds: ids =>
            subscriptionRepository.findOwnersWithBilledSubscription(SubscriptionOwnerType.User, ids),
        }
      ).catch((error: unknown) => {
        req.logger.warn('Whether detection accounts have paid could not be read; listing without it', {
          errorName: error instanceof Error ? error.name : typeof error,
        });
        return [];
      });
      const fastKeyUserIds = [
        ...new Set(data.filter(item => item.detector === 'fastKeyFarming').flatMap(item => item.userIds)),
      ];
      const nonApiUsageRead = usageEventRepository
        .nonApiUsageByUsers(fastKeyUserIds)
        .then(usage =>
          fastKeyUserIds.map(userId => ({
            userId,
            events: usage[userId]?.events ?? 0,
            lastAt: usage[userId]?.lastAt ?? null,
          }))
        )
        .catch((error: unknown) => {
          req.logger.warn('Detection non-API usage could not be read; listing without it', {
            errorName: error instanceof Error ? error.name : typeof error,
          });
          return [];
        });
      const spendingNowRead = spendingSinceDetection(data, windows =>
        usageEventRepository.creditsChargedInWindows(windows)
      ).catch((error: unknown) => {
        req.logger.warn('Detection spend since detection could not be read; listing without it', {
          errorName: error instanceof Error ? error.name : typeof error,
        });
        return null;
      });
      const { caseAccounts, briefs } = await loadCaseBriefs({
        items: data,
        burstPeers,
        accounts,
        includeUsage: true,
        includeLargerCases: true,
        onEvidenceReadError: (read, error) =>
          req.logger.warn('Detection case brief evidence could not be read; shown without it', {
            read,
            errorName: error instanceof Error ? error.name : typeof error,
          }),
      }).catch((error: unknown): CaseBriefs => {
        req.logger.warn('Detection case briefs could not be built; listing without them', {
          errorName: error instanceof Error ? error.name : typeof error,
        });
        return { caseAccounts: [], briefs: [] };
      });
      const accountActivity = await activityRead;
      const accountPaid = await paidRead;
      const nonApiUsage = await nonApiUsageRead;
      const spendingNow = await spendingNowRead;
      res.setHeader('Cache-Control', 'private, no-store');
      respond(res, shadowDetectionListSchema, {
        data,
        truncated,
        summary,
        accounts,
        accountActivity,
        accountPaid,
        nonApiUsage,
        spendingNow,
        burstPeers,
        reviewers,
        caseAccounts,
        briefs,
      });
    })
  );

export const config = { api: { externalResolver: true } };
export default handler;
