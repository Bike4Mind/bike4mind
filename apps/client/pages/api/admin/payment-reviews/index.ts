import {
  ApiKeyScope,
  PAYMENT_REVIEW_LIST_LIMIT,
  paymentReviewListQuerySchema,
  paymentReviewListSchema,
  type PaymentReviewItem,
  type PaymentReviewListItem,
  type PaymentReviewSubject,
} from '@bike4mind/common';
import { organizationRepository, paymentReviewRepository, userRepository } from '@bike4mind/database';
import { rateLimit } from '@bike4mind/server-utils/middlewares/rateLimit';
import { Config } from '@bike4mind/server-utils/utils/config';
import { BadRequestError } from '@bike4mind/server-utils/utils/errors';
import { asyncHandler } from '@server/middlewares/asyncHandler';
import { adminApi } from '@server/middlewares/adminApi';
import { respond } from '@server/utils/respond';

const ONE_MINUTE_MS = 60_000;
export const PAYMENT_REVIEWS_RATE_LIMIT = 60;

/** The key decides which Stripe dashboard holds the reviews, whatever the stage is called. */
const billsInLiveMode = (): boolean => /^(sk|rk)_live_/.test(Config.STRIPE_SECRET_KEY ?? '');

const subjectIds = (reviews: PaymentReviewItem[], subject: PaymentReviewSubject): string[] => [
  ...new Set(reviews.flatMap(review => (review.subject === subject && review.subjectId ? [review.subjectId] : []))),
];

async function withCustomers(reviews: PaymentReviewItem[]): Promise<PaymentReviewListItem[]> {
  const organizationIds = subjectIds(reviews, 'organization');
  const [users, organizations] = await Promise.all([
    userRepository.findByIds(subjectIds(reviews, 'user')),
    organizationIds.length > 0 ? organizationRepository.find({ _id: { $in: organizationIds } }, { name: 1 }) : [],
  ]);
  const userById = new Map(users.map(user => [String(user.id), user]));
  const organizationById = new Map(organizations.map(organization => [String(organization.id), organization]));
  return reviews.map(review => {
    const user = review.subject === 'user' ? userById.get(review.subjectId ?? '') : undefined;
    const organization = review.subject === 'organization' ? organizationById.get(review.subjectId ?? '') : undefined;
    return {
      ...review,
      customerName: user?.name || organization?.name || null,
      customerEmail: user?.email || null,
    };
  });
}

/**
 * The admin Payment reviews page: Stripe Radar reviews, oldest first. Read-only; approving and
 * refunding happen in Stripe.
 */
const handler = adminApi({
  auth: 'jwtOnly',
  requiredScopes: [ApiKeyScope.ADMIN],
  adminPermissions: { GET: 'support:read' },
})
  .use(rateLimit({ limit: PAYMENT_REVIEWS_RATE_LIMIT, windowMs: ONE_MINUTE_MS, bucket: 'admin-payment-reviews' }))
  .get(
    asyncHandler(async (req, res) => {
      const parsed = paymentReviewListQuerySchema.safeParse(req.query);
      if (!parsed.success) throw new BadRequestError('Unknown state filter');
      const [{ data, truncated }, openCount] = await Promise.all([
        paymentReviewRepository.list({ ...parsed.data, limit: PAYMENT_REVIEW_LIST_LIMIT }),
        paymentReviewRepository.countOpen(),
      ]);
      res.setHeader('Cache-Control', 'private, no-store');
      respond(res, paymentReviewListSchema, {
        data: await withCustomers(data),
        truncated,
        openCount,
        livemode: billsInLiveMode(),
      });
    })
  );

export const config = { api: { externalResolver: true } };
export default handler;
