import { adminApi } from '@server/middlewares/adminApi';
import { userRepository } from '@bike4mind/database/models/auth/UserModel';
import { emailPreferencesRepository } from '@bike4mind/database/models/infra/email/EmailPreferencesModel';
import { withTransaction } from '@bike4mind/db-core';
import {
  EmailCategory,
  type EmailPreferencesView,
  assertCanActOnAdminTarget,
  toEmailPreferencesView,
} from '@bike4mind/common';
import { BadRequestError, ConflictError, NotFoundError } from '@bike4mind/server-utils/utils/errors';
import { parseAdminActionReason, recordAdminActionFromRequest } from '@bike4mind/server-utils/utils/adminAudit';
import { z } from 'zod';

const campaignCategory = z
  .nativeEnum(EmailCategory)
  .refine(category => category !== EmailCategory.TRANSACTIONAL, { message: 'Account emails are always sent' });

/**
 * `resubscribe` is the support reset; `unsubscribe` puts back what a reset removed (its Undo).
 * `global` targets "Unsubscribe from all". Neither direction touches an SES suppression.
 */
const PostBodySchema = z.object({
  action: z.enum(['resubscribe', 'unsubscribe']),
  categories: z.array(campaignCategory).max(Object.values(EmailCategory).length),
  global: z.boolean(),
  reason: z.unknown(),
});

const viewFor = async (email: string): Promise<EmailPreferencesView> => {
  const prefs = await emailPreferencesRepository.findByEmail(email);
  return prefs ? toEmailPreferencesView(prefs) : { email, unsubscribedCategories: [], globalUnsubscribe: false };
};

const loadUser = async (userId: unknown) => {
  if (typeof userId !== 'string' || !userId) throw new BadRequestError('Invalid user ID');
  const user = await userRepository.findById(userId);
  if (!user) throw new NotFoundError('User not found');
  return user;
};

/**
 * GET  /api/admin/users/:userId/email-preferences - the user's campaign email preferences, for support.
 * POST /api/admin/users/:userId/email-preferences - reset (or restore) them, with an audited reason.
 * The user-facing twins are pages/api/email/preferences.ts and pages/api/email/unsubscribe.ts.
 */
const handler = adminApi({
  auth: 'jwtOnly',
  adminPermissions: { GET: 'support:read', POST: 'users:moderate' },
})
  .get(async (req, res) => {
    const user = await loadUser(req.query.userId);
    if (!user.email) return res.json({ data: null });
    return res.json({ data: await viewFor(user.email) });
  })
  .post(async (req, res) => {
    const user = await loadUser(req.query.userId);
    assertCanActOnAdminTarget(req.user, user, 'change the email preferences of');
    if (!user.email) throw new BadRequestError('This user has no email address');

    const body = PostBodySchema.parse(req.body ?? {});
    const reason = parseAdminActionReason(body.reason);
    if (body.categories.length === 0 && !body.global) throw new BadRequestError('Nothing to change');

    const email = user.email;
    // One transaction, so a failed write leaves neither a partial reset nor an unaudited one.
    await withTransaction(async () => {
      if (body.action === 'resubscribe') {
        if (body.global) {
          const cleared = await emailPreferencesRepository.clearGlobalUnsubscribe(email);
          if (!cleared.ok) throw new ConflictError('This address is suppressed after a bounce or complaint');
        }
        for (const category of body.categories) {
          await emailPreferencesRepository.resubscribeToCategory(email, category);
        }
      } else {
        for (const category of body.categories) {
          await emailPreferencesRepository.unsubscribeFromCategory(email, category);
        }
        if (body.global) await emailPreferencesRepository.globalUnsubscribe(email);
      }

      const changed = [...(body.global ? ['all'] : []), ...body.categories].join(', ');
      await recordAdminActionFromRequest(req, {
        action: body.action === 'resubscribe' ? 'user.email_preferences.reset' : 'user.email_preferences.restored',
        target: { kind: 'user', id: user.id, displayName: user.email ?? user.username },
        summary: `${body.action === 'resubscribe' ? 're-subscribed' : 'unsubscribed'} email: ${changed}`,
        reason,
      });
    });

    return res.json({ data: await viewFor(email) });
  });

export const config = {
  api: { externalResolver: true },
};

export default handler;
