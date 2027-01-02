import { z } from 'zod';

/**
 * Stripe Radar payment reviews as the platform tracks them, one record per Stripe review id. The
 * webhook writes the record as reviews open and close, and the hourly payment review sync
 * (apps/workers/src/cron/paymentReviewSync.ts) repairs whatever the webhook missed. Approving or
 * refunding happens only in Stripe; the admin Payment reviews page reads this and links there.
 */

/** Who the reviewed payment belongs to, as far as this stage can tell. */
export const PAYMENT_REVIEW_SUBJECTS = ['user', 'organization', 'unmatched'] as const;
export type PaymentReviewSubject = (typeof PAYMENT_REVIEW_SUBJECTS)[number];

export const PAYMENT_REVIEW_STATES = ['open', 'closed'] as const;
export type PaymentReviewState = (typeof PAYMENT_REVIEW_STATES)[number];

/** Reviews returned by one list request; the table pages locally, `truncated` says the cap was hit. */
export const PAYMENT_REVIEW_LIST_LIMIT = 500;

/** How long a review may stay open before the page marks it and the sync reminds LiveOps about it. */
export const PAYMENT_REVIEW_OVERDUE_MS = 24 * 60 * 60 * 1000;

export const ADMIN_PAYMENT_REVIEWS_TAB_SLUG = 'payment-reviews';

export const paymentReviewItemSchema = z.object({
  id: z.string(),
  stripeReviewId: z.string(),
  chargeId: z.string().nullable(),
  paymentIntentId: z.string().nullable(),
  /** Minor units of `currency`. */
  amount: z.number(),
  /** Stripe's lowercase ISO code. */
  currency: z.string(),
  /** Radar's level, e.g. normal, elevated, highest; null when Stripe reports none. */
  riskLevel: z.string().nullable(),
  riskScore: z.number().nullable(),
  /** Stripe's opened_reason: rule or manual. */
  openedReason: z.string(),
  subject: z.enum(PAYMENT_REVIEW_SUBJECTS),
  /** The user or organization id; null when unmatched. */
  subjectId: z.string().nullable(),
  openedAt: z.date(),
  closedAt: z.date().nullable(),
  /** Stripe's closed_reason, e.g. approved, refunded; null while open or when Stripe gives none. */
  closedReason: z.string().nullable(),
  livemode: z.boolean(),
  remindedAt: z.date().nullable(),
});
export type PaymentReviewItem = z.infer<typeof paymentReviewItemSchema>;

/** The subject's current name and email, read when the list is served rather than stored. */
export const paymentReviewListItemSchema = paymentReviewItemSchema.extend({
  customerName: z.string().nullable(),
  customerEmail: z.string().nullable(),
});
export type PaymentReviewListItem = z.infer<typeof paymentReviewListItemSchema>;

export const paymentReviewListSchema = z.object({
  data: z.array(paymentReviewListItemSchema),
  truncated: z.boolean(),
  /** Every open review, whatever the state filter. */
  openCount: z.number().int(),
  /** Whether this stage bills in Stripe live mode, which decides where the Stripe queue link goes. */
  livemode: z.boolean(),
});
export type PaymentReviewList = z.infer<typeof paymentReviewListSchema>;

export const paymentReviewListQuerySchema = z.object({
  state: z.enum(PAYMENT_REVIEW_STATES).optional(),
});
export type PaymentReviewListQuery = z.infer<typeof paymentReviewListQuerySchema>;
