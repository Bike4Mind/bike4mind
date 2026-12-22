import type { IncomingHttpHeaders } from 'node:http';
import { emailJobRepository, emailPreferencesRepository, emailSendAttemptRepository } from '@bike4mind/database';
import {
  canLinkResubscribe,
  EMAIL_CATEGORY_LABELS,
  EmailCategory,
  type IEmailSendAttemptDocument,
  type ResubscribeLink,
  toEmailPreferencesView,
} from '@bike4mind/common';
import { baseApi } from '@server/middlewares/baseApi';
import { BadRequestError, ConflictError, ForbiddenError } from '@bike4mind/server-utils/utils/errors';
import * as z from 'zod';

/**
 * `{category}` unsubscribes and `{category, action: 'resubscribe'}` re-subscribes one category.
 * `{globalUnsubscribe: true}` unsubscribes from everything and `{globalUnsubscribe: false}` undoes it.
 */
const unsubscribeBodySchema = z
  .object({
    category: z.nativeEnum(EmailCategory).optional(),
    globalUnsubscribe: z.boolean().optional(),
    action: z.enum(['unsubscribe', 'resubscribe']).optional(),
  })
  .refine(body => !(body.globalUnsubscribe === true && body.action === 'resubscribe'), {
    message: 'globalUnsubscribe: true cannot be combined with a re-subscribe',
  })
  .refine(body => !(body.globalUnsubscribe === false && body.category), {
    message: 'globalUnsubscribe: false cannot be combined with a category',
  });

const SUPPRESSED_ADDRESS_MESSAGE =
  'Emails to this address were stopped after a delivery problem. Contact support to get emails again.';

const STALE_LINK_MESSAGE =
  'This link is from an email older than your latest unsubscribe. Use a newer email, or sign in and change it in Settings.';

/**
 * The tracking token outlives its email (forwards, logged pixel and click URLs), so a re-subscribe through it is
 * conditional on the link's standing, checked inside the preference write (EmailPreferencesModel linkMayResubscribe).
 */
const linkOf = (attempt: IEmailSendAttemptDocument): ResubscribeLink => ({
  attemptId: attempt.id,
  sentAt: attempt.createdAt,
});

/** Request header carrying the email's tracking token; the unsubscribe page reads it from its link. */
const UNSUBSCRIBE_TOKEN_HEADER = 'x-unsubscribe-token';

const readToken = (headers: IncomingHttpHeaders): string | undefined => {
  const value = headers[UNSUBSCRIBE_TOKEN_HEADER];
  return typeof value === 'string' && value ? value : undefined;
};

const handler = baseApi({ auth: false })
  .get(async (req, res) => {
    const token = readToken(req.headers);

    if (!token) {
      throw new BadRequestError('Token is required');
    }

    // Find attempt by tracking token to get email
    const attempt = await emailSendAttemptRepository.findByTrackingToken(token);
    if (!attempt) {
      throw new BadRequestError('Invalid or expired token');
    }

    // Get or create preferences
    const prefs = await emailPreferencesRepository.findOrCreate(attempt.recipientEmail);
    // The category this email was sent under, so the page can point at it; absent once the campaign is deleted.
    const job = await emailJobRepository.findById(attempt.jobId);

    return res.json({
      email: attempt.recipientEmail,
      ...(job?.category && { category: job.category }),
      preferences: toEmailPreferencesView(prefs),
      categories: Object.values(EmailCategory),
      canResubscribe: canLinkResubscribe(prefs, linkOf(attempt)),
    });
  })
  .post(async (req, res) => {
    const token = readToken(req.headers);
    const { category, globalUnsubscribe, action } = unsubscribeBodySchema.parse(req.body ?? {});

    if (!token) {
      throw new BadRequestError('Token is required');
    }

    // Find attempt by tracking token to get email
    const attempt = await emailSendAttemptRepository.findByTrackingToken(token);
    if (!attempt) {
      throw new BadRequestError('Invalid or expired token');
    }

    if (globalUnsubscribe) {
      await emailPreferencesRepository.globalUnsubscribe(attempt.recipientEmail, attempt.id);
      return res.json({
        success: true,
        message: 'You have been unsubscribed from every category. Account emails still arrive.',
      });
    }

    if (category && action === 'resubscribe') {
      const resubscribed = await emailPreferencesRepository.resubscribeToCategory(
        attempt.recipientEmail,
        category,
        linkOf(attempt)
      );
      if (!resubscribed.ok) throw new ForbiddenError(STALE_LINK_MESSAGE);
      return res.json({ success: true, message: `You're re-subscribed to ${EMAIL_CATEGORY_LABELS[category]}.` });
    }

    if (globalUnsubscribe === false && !category) {
      const cleared = await emailPreferencesRepository.clearGlobalUnsubscribe(attempt.recipientEmail, linkOf(attempt));
      if (!cleared.ok && cleared.reason === 'stale_link') throw new ForbiddenError(STALE_LINK_MESSAGE);
      if (!cleared.ok) throw new ConflictError(SUPPRESSED_ADDRESS_MESSAGE);
      return res.json({ success: true, message: "You're subscribed again. Choose which emails you get below." });
    }

    if (category) {
      await emailPreferencesRepository.unsubscribeFromCategory(attempt.recipientEmail, category, attempt.id);
      return res.json({
        success: true,
        message: `You have been unsubscribed from ${EMAIL_CATEGORY_LABELS[category]}.`,
      });
    }

    throw new BadRequestError('Either category or globalUnsubscribe is required');
  });

export const config = {
  api: {
    externalResolver: true,
  },
};

export default handler;
