import { respond } from '@server/utils/respond';
import { z } from 'zod';
import {
  ApiKeyScope,
  MODERATION_PAGE_READ,
  canAccessAdmin,
  isFullAdmin,
  SIGNUP_DOMAIN_HOLD_REASON_FILTER_KEYS,
  SIGNUP_DOMAIN_HOLD_STATUS_FILTERS,
  signupDomainHoldRowSchema,
  type SignupDomainHoldRow,
  type SignupDomainReview,
} from '@bike4mind/common';
import {
  adminSettingsRepository,
  disposableDomainRepository,
  DomainIntelligenceModel,
  signupDomainHoldListRepository,
  SignupDomainReviewModel,
  signupDomainReviewRepository,
  withTransaction,
} from '@bike4mind/database';
import type { Logger } from '@bike4mind/observability';
import { findEmailsRefusedByDomainHold } from '@bike4mind/services/userService/disposableEmail';
import { getSettingsMap, getSettingsValue } from '@bike4mind/utils';
import { signupProtection } from '@bike4mind/server-utils/auth/signupProtection';
import { BadRequestError } from '@bike4mind/server-utils/utils/errors';
import { adminApi, requireAdminPermission } from '@server/middlewares/adminApi';
import { asyncHandler } from '@server/middlewares/asyncHandler';
import { releaseHeldSignupCredits } from '@bike4mind/server-utils/security/signupDomainHoldAssessment/releaseHeldSignupCredits';
import { isSelfOrImpersonator, recordAdminActionFromRequest } from '@bike4mind/server-utils/utils/adminAudit';

const decisionSchema = z.object({
  domain: z.string().min(1).max(253),
  action: z.enum(['confirm', 'release']),
  afterUserId: z
    .string()
    .regex(/^[a-f0-9]{24}$/i)
    .optional(),
  // Set only by an explicit admin Release, never by a payout retry or a continuation page: it lets the admin
  // take over a hold the advisory assessment released, so the release becomes theirs and stays permanent.
  overrideAutoDecision: z.boolean().optional(),
});

const PAGE_SIZE = 25;
const DAY_MS = 24 * 60 * 60 * 1000;

const listQuerySchema = z.object({
  page: z.coerce.number().int().min(1).max(10000).default(1),
  // Pending by default: those are the rows that still need a decision.
  status: z.enum(SIGNUP_DOMAIN_HOLD_STATUS_FILTERS).default('pending'),
  reason: z.enum(SIGNUP_DOMAIN_HOLD_REASON_FILTER_KEYS).optional(),
  includeOlder: z.enum(['true', 'false']).default('false'),
});

const statusCountsSchema = z.object(
  Object.fromEntries(SIGNUP_DOMAIN_HOLD_STATUS_FILTERS.map(status => [status, z.number()])) as Record<
    (typeof SIGNUP_DOMAIN_HOLD_STATUS_FILTERS)[number],
    z.ZodNumber
  >
);

const sourceStatusSchema = z.object({
  source: z.string(),
  count: z.number(),
  lastSuccessAt: z.date().optional(),
  lastError: z.string().optional(),
  lastErrorAt: z.date().optional(),
});

/**
 * Marks each blocked hold with whether signup refuses its domain now. A failed read leaves the mark off
 * rather than failing the list, which is where a wrong hold gets released.
 */
async function withSignupRefusal(reviews: SignupDomainReview[], logger: Logger): Promise<SignupDomainHoldRow[]> {
  const probe = (domain: string) => `signup@${domain}`;
  const blocked = reviews.filter(review => review.status === 'blocked');
  if (blocked.length === 0) return reviews;
  try {
    const refused = await findEmailsRefusedByDomainHold(
      blocked.map(review => probe(review.domain)),
      signupProtection
    );
    return reviews.map(review =>
      review.status === 'blocked' ? { ...review, signupsRefused: refused.has(probe(review.domain)) } : review
    );
  } catch (error) {
    logger.warn('Signup refusal state could not be read for the holds list', error);
    return reviews;
  }
}

const handler = adminApi({
  auth: 'jwtOnly',
  requiredScopes: [ApiKeyScope.ADMIN],
  adminPermissions: { GET: MODERATION_PAGE_READ, POST: 'users:moderate' },
})
  .get(
    asyncHandler(async (req, res) => {
      const parsed = listQuerySchema.safeParse(req.query);
      if (!parsed.success) throw new BadRequestError('Invalid page, status, reason or includeOlder');
      const { page, status, reason, includeOlder } = parsed.data;
      const settings = await getSettingsMap(
        { adminSettings: adminSettingsRepository },
        { names: ['signupDomainHoldsSettledVisibleDays'] }
      );
      const settledVisibleDays = getSettingsValue('signupDomainHoldsSettledVisibleDays', settings, 90);
      const settledSince = includeOlder === 'true' ? undefined : new Date(Date.now() - settledVisibleDays * DAY_MS);
      const [data, counts, sources, intelCacheSize] = await Promise.all([
        signupDomainHoldListRepository.list({ status, reason, settledSince }, page, PAGE_SIZE),
        signupDomainHoldListRepository.countByStatus({ reason, settledSince }),
        disposableDomainRepository.getDisposableSourceStatus(),
        DomainIntelligenceModel.estimatedDocumentCount(),
      ]);
      respond(
        res,
        z.object({
          data: z.array(signupDomainHoldRowSchema),
          total: z.number(),
          counts: statusCountsSchema,
          settledVisibleDays: z.number(),
          sources: z.array(sourceStatusSchema),
          intelCacheSize: z.number(),
        }),
        {
          data: await withSignupRefusal(data, req.logger),
          total: counts[status],
          counts,
          settledVisibleDays,
          sources,
          intelCacheSize,
        }
      );
    })
  )
  .post(
    asyncHandler(async (req, res) => {
      const parsed = decisionSchema.safeParse(req.body);
      if (!parsed.success) throw new BadRequestError('Expected a domain and confirm/release action');
      const { domain, action, afterUserId, overrideAutoDecision } = parsed.data;
      // Releasing pays out the pending free credits of every account on the domain.
      if (action === 'release') requireAdminPermission(req, 'credits:adjust');
      const status = action === 'release' ? 'released' : 'blocked';
      // A strict audit entry rides in the same transaction, so an unrecorded decision rolls back.
      const review = await withTransaction(async () => {
        // Release continuation pages and grant retries re-post an already released hold; that is not a new
        // decision, so it must not rewrite who (or which policy) released it. Only an explicit admin Release
        // of an automated release goes on to take it over.
        if (action === 'release') {
          const released = await SignupDomainReviewModel.findOne({ domain, status: 'released' });
          if (released && !(overrideAutoDecision && released.autoDecision)) return released;
        }
        const previous = await signupDomainReviewRepository.decideAsAdmin(domain, status, req.user.id, new Date());
        if (!previous) return null;
        await recordAdminActionFromRequest(req, {
          action: action === 'release' ? 'signup_domain_hold.released' : 'signup_domain_hold.confirmed',
          target: { kind: 'system', id: `signup-domain-hold:${domain}`, displayName: domain },
          summary: `${action === 'release' ? 'released' : 'confirmed'} the signup domain hold on ${domain}`,
          changes: [{ field: 'status', before: previous.status, after: status }],
          details: {
            reason: previous.reason,
            ...(previous.autoDecision ? { overrodeAutoDecision: previous.autoDecision.policy } : {}),
          },
        });
        return previous;
      });
      if (!review) throw new BadRequestError('Hold not found or already resolved with another decision');
      // A retry on an automated release keeps its decision, so it pays only the accounts that release judged,
      // within the daily free-grant budget like the release itself; the rest of the domain stays watched.
      // (A takeover also returns the pre-update automated row, so the override flag is what tells them apart.)
      const retriesAutoRelease =
        action === 'release' && !overrideAutoDecision && review.status === 'released' && !!review.autoDecision;
      const fullAdmin = isFullAdmin(req.user);
      // A delegate never pays out to itself or to an account with admin access; those stay pending.
      const skipUser = fullAdmin
        ? undefined
        : (user: Parameters<typeof canAccessAdmin>[0] & { _id: unknown }) =>
            isSelfOrImpersonator(req.user, String(user._id)) || canAccessAdmin(user);
      const { creditsReleased, remaining, nextCursor } =
        action !== 'release'
          ? { creditsReleased: 0, remaining: 0, nextCursor: null }
          : retriesAutoRelease
            ? await releaseHeldSignupCredits(domain, {
                onlyUserIds: review.cohortUserIds ?? [],
                reason: 'Signup domain hold payout retried by admin',
                bypassBudget: false,
                logger: req.logger,
                skipUser,
              })
            : await releaseHeldSignupCredits(domain, {
                afterUserId,
                reason: 'Signup domain hold released by admin',
                bypassBudget: true,
                logger: req.logger,
                skipUser,
              });
      res.status(200).json({ status, creditsReleased, remaining, nextCursor });
    })
  );

export const config = { api: { externalResolver: true } };
export default handler;
