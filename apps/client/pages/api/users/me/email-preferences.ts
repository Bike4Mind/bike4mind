import { Request } from 'express';
import { z } from 'zod';
import {
  BadRequestError,
  IEmailPreferencesDocument,
  UnauthorizedError,
  USER_EDITABLE_EMAIL_CATEGORIES,
  UserEditableEmailCategory,
} from '@bike4mind/common';
import { emailPreferencesRepository } from '@bike4mind/database/models/infra/email/EmailPreferencesModel';
import { baseApi } from '@server/middlewares/baseApi';
import { rateLimit } from '@bike4mind/server-utils/middlewares/rateLimit';

export const EMAIL_PREFERENCES_RATE_LIMIT = 30;
const ONE_MINUTE_MS = 60 * 1000;

export const updateEmailPreferencesSchema = z.union([
  z.object({ category: z.enum(USER_EDITABLE_EMAIL_CATEGORIES), subscribed: z.boolean() }).strict(),
  z.object({ globalUnsubscribe: z.boolean() }).strict(),
]);

export interface EmailPreferencesResponse {
  globalUnsubscribe: boolean;
  unsubscribedCategories: UserEditableEmailCategory[];
  /** Delivery is suppressed after a bounce or complaint; only support can lift it. */
  suppressed: boolean;
  categories: readonly UserEditableEmailCategory[];
}

const isEditable = (category: string): category is UserEditableEmailCategory =>
  (USER_EDITABLE_EMAIL_CATEGORIES as readonly string[]).includes(category);

const toResponse = (prefs: IEmailPreferencesDocument | null): EmailPreferencesResponse => ({
  globalUnsubscribe: prefs?.globalUnsubscribe ?? false,
  unsubscribedCategories: (prefs?.unsubscribedCategories ?? []).filter(isEditable),
  // suppressedAt is written by the bounce/complaint pipeline and may not be a declared schema path.
  suppressed: Boolean((prefs as { suppressedAt?: unknown } | null)?.suppressedAt),
  categories: USER_EDITABLE_EMAIL_CATEGORIES,
});

const sessionIdentity = (req: Request) => {
  const email: unknown = req.user?.email;
  const userId: unknown = req.user?.id;
  if (typeof email !== 'string' || !email || typeof userId !== 'string' || !userId)
    throw new UnauthorizedError('A signed-in account with an email address is required');
  return { email, userId };
};

/**
 * GET/PATCH /api/users/me/email-preferences - the caller's own marketing email preferences.
 * First-party only (`jwtOnly`); the address is always the session user's, never one from the request.
 */
const handler = baseApi({ auth: 'jwtOnly' })
  .use(rateLimit({ limit: EMAIL_PREFERENCES_RATE_LIMIT, windowMs: ONE_MINUTE_MS, bucket: 'email-preferences' }))
  .get(async (req, res) => {
    const { email } = sessionIdentity(req);
    const prefs = await emailPreferencesRepository.findByEmail(email);
    res.setHeader('Cache-Control', 'private, no-store');
    return res.status(200).json(toResponse(prefs));
  })
  .patch(async (req, res) => {
    const { email, userId } = sessionIdentity(req);
    const parsed = updateEmailPreferencesSchema.safeParse(req.body);
    if (!parsed.success) throw new BadRequestError('Invalid email preferences update');

    const update = parsed.data;
    const prefs =
      'category' in update
        ? await emailPreferencesRepository.setCategorySubscribed(email, userId, update.category, update.subscribed)
        : await emailPreferencesRepository.setGlobalUnsubscribe(email, userId, update.globalUnsubscribe);
    res.setHeader('Cache-Control', 'private, no-store');
    return res.status(200).json(toResponse(prefs));
  });

export const config = {
  api: {
    externalResolver: true,
  },
};

export default handler;
