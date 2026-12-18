import { baseApi } from '@server/middlewares/baseApi';
import { emailPreferencesRepository } from '@bike4mind/database/models/infra/email/EmailPreferencesModel';
import { EmailCategory, toEmailPreferencesView } from '@bike4mind/common';
import { BadRequestError, ConflictError, ForbiddenError } from '@bike4mind/server-utils/utils/errors';
import { z } from 'zod';

const PatchBodySchema = z.union([
  z
    .object({
      // Account emails are always sent, so they cannot be toggled.
      category: z.nativeEnum(EmailCategory).refine(category => category !== EmailCategory.TRANSACTIONAL, {
        message: 'Account emails are always sent',
      }),
      subscribed: z.boolean(),
    })
    .strict(),
  z.object({ globalUnsubscribe: z.literal(false) }).strict(),
]);

const SUPPRESSED_ADDRESS_MESSAGE =
  'Emails to this address were stopped after a delivery problem. Contact support to get emails again.';

const UNVERIFIED_EMAIL_MESSAGE = 'Verify your email to manage email preferences.';

/**
 * Preferences are keyed by address and shared with subscriber rows, so only an owner who verified the address
 * may read or change them (as in server-utils email/emailRecipients.ts isLoggedInUsersAudienceMember).
 */
const requireVerifiedEmail = (user: { email?: string | null; emailVerified?: boolean }): string => {
  if (!user.email) throw new BadRequestError('Your account has no email address');
  if (user.emailVerified !== true) throw new ForbiddenError(UNVERIFIED_EMAIL_MESSAGE);
  return user.email;
};

/**
 * GET   /api/email/preferences - the signed-in user's campaign email preferences, keyed by their email.
 * PATCH /api/email/preferences - `{category, subscribed}` toggles one category; `{globalUnsubscribe: false}`
 * undoes "Unsubscribe from all". A suppressed address (bounce or complaint) cannot be turned back on here.
 * The token-gated twin for email links is pages/api/email/unsubscribe.ts.
 */
const handler = baseApi({ auth: 'jwtOnly' })
  .get(async (req, res) => {
    const email = requireVerifiedEmail(req.user!);
    const prefs = await emailPreferencesRepository.findOrCreate(email, req.user!.id);
    return res.json({ data: toEmailPreferencesView(prefs) });
  })
  .patch(async (req, res) => {
    const email = requireVerifiedEmail(req.user!);
    const body = PatchBodySchema.parse(req.body ?? {});

    if ('globalUnsubscribe' in body) {
      const cleared = await emailPreferencesRepository.clearGlobalUnsubscribe(email);
      if (!cleared.ok) throw new ConflictError(SUPPRESSED_ADDRESS_MESSAGE);
    } else if (body.subscribed) {
      await emailPreferencesRepository.resubscribeToCategory(email, body.category);
    } else {
      await emailPreferencesRepository.unsubscribeFromCategory(email, body.category);
    }

    const prefs = await emailPreferencesRepository.findOrCreate(email, req.user!.id);
    return res.json({ data: toEmailPreferencesView(prefs) });
  });

export const config = {
  api: { externalResolver: true },
};

export default handler;
