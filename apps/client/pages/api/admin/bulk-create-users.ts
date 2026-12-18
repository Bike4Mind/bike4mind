import { grantPackageRepository, userRepository, withTransaction } from '@bike4mind/database';
import {
  ApiKeyScope,
  MAX_STORAGE_LIMIT_MB,
  AuthEvents,
  GRANT_PACKAGE_INBOX_CLAIMED_MESSAGE,
  grantPackageRefusalMessage,
  grantPackageUserTags,
  redactUserSecretsForSelf,
  sanitizeLandingPath,
  sanitizeUsername,
  selfUserResponseSchema,
} from '@bike4mind/common';
import { respond } from '@server/utils/respond';
import { referService, userService } from '@bike4mind/services';
import { logEvent } from '@bike4mind/server-utils/utils/analyticsLog';
import { asyncHandler } from '@server/middlewares/asyncHandler';
import { adminApi } from '@server/middlewares/adminApi';
import { BadRequestError } from '@bike4mind/server-utils/utils/errors';
import { EmailEvents } from '@bike4mind/server-utils/utils/eventBus';
import { getLogoUrl, buildEmailLogoImg, escapeHtml } from '@bike4mind/server-utils/utils/mailer/emailHelpers';
import { randomUUID } from 'crypto';
import { z } from 'zod';
import { emitSignupFunnelEvents, recordAccountLane } from '@server/analytics/funnel';
import { recordAdminActionFromRequest } from '@bike4mind/server-utils/utils/adminAudit';
import { assertCanSeedAccount } from '@server/admin/assertCanSeedAccount';

const AUDITED_USER_ID_LIMIT = 100;

const userImportSchema = z.object({
  email: z.email('Invalid email format'),
  first: z.string().optional(),
  last: z.string().optional(),
  startingCredits: z.number().int().min(0, 'Credits must be a positive number').optional(),
  startingStorage: z.number().int().min(0, 'Storage must be a positive number').max(MAX_STORAGE_LIMIT_MB).optional(),
  tags: z.array(z.string()).optional(),
  landingPath: z
    .string()
    .trim()
    .optional()
    .refine(value => !value || sanitizeLandingPath(value) !== null, {
      message: 'must be a same-origin path starting with a single /',
    }),
});

interface UserImportRow {
  email: string;
  first?: string;
  last?: string;
  startingCredits?: number;
  startingStorage?: number;
  tags?: string[];
  landingPath?: string;
}

const bulkCreateResponseSchema = z.object({
  success: z.literal(true),
  results: z.array(
    z.discriminatedUnion('success', [
      z.object({ success: z.literal(true), email: z.string(), user: selfUserResponseSchema }),
      // Echoes the row as submitted: it failed validation, so its email may be missing or not a string.
      z.object({ success: z.literal(false), email: z.unknown().optional(), error: z.string() }),
    ])
  ),
});

const handler = adminApi({ requiredScopes: [ApiKeyScope.ADMIN], adminPermissions: { POST: 'settings:manage' } }).post(
  asyncHandler<{}, unknown, { users: UserImportRow[]; grantPackageId?: string }>(async (req, res) => {
    const { users, grantPackageId } = req.body;

    if (!Array.isArray(users) || users.length === 0) {
      throw new BadRequestError('Invalid input: users array is required and must not be empty');
    }
    if (grantPackageId !== undefined && (typeof grantPackageId !== 'string' || grantPackageId.length === 0)) {
      throw new BadRequestError('Invalid grant package id');
    }
    const grantPackage = grantPackageId
      ? await referService.requireActiveGrantPackage(grantPackageId, grantPackageRepository)
      : null;
    const packageTags = grantPackage ? grantPackageUserTags(grantPackage) : [];

    // Checked over the whole request before any row is created, so a refused grant creates nobody.
    // Rows are unvalidated here; non-numeric credits and non-string tags fail per-row validation later.
    const rowTags = users.flatMap(row => (Array.isArray(row?.tags) ? row.tags.filter(t => typeof t === 'string') : []));
    await assertCanSeedAccount(req, {
      credits: grantPackage
        ? grantPackage.credits
        : users.reduce(
            (max, row) => (typeof row?.startingCredits === 'number' ? Math.max(max, row.startingCredits) : max),
            0
          ),
      tags: [...packageTags, ...rowTags],
    });

    // Package rows create one at a time: each reserves against the same package caps, and parallel
    // transactions on one package document would contend on write conflicts and retry.
    let packageQueue: Promise<unknown> = Promise.resolve();
    const inPackageQueue = <T>(fn: () => Promise<T>): Promise<T> => {
      const run = packageQueue.then(fn);
      packageQueue = run.catch(() => undefined);
      return run;
    };

    const createdUserIds: string[] = [];
    const startingCreditsById = new Map<string, number>();
    const results = await Promise.all(
      users.map(async userData => {
        try {
          const validatedData = userImportSchema.parse(userData);

          // Derived from the address, so coerce it into the username rules rather than reject the row.
          const username = sanitizeUsername(validatedData.email.split('@')[0]) || `user-${randomUUID().slice(0, 8)}`;

          const startingCredits = grantPackage ? grantPackage.credits : (validatedData.startingCredits ?? 0);
          const createRowUser = () =>
            userService.createUser(
              {
                username,
                email: validatedData.email,
                name: `${validatedData.first || ''} ${validatedData.last || ''}`.trim() || validatedData.email,
                initialCredits: startingCredits,
                record: {
                  // Passwordless: no usable password. Store null so `password`
                  // presence stays a truthful signal. Users sign in via OTC.
                  password: null,
                  hasUsablePassword: false,
                  storageLimit: grantPackage?.storageMb ?? validatedData.startingStorage,
                },
              },
              {
                db: {
                  users: userRepository,
                },
              }
            );

          // A refused reservation rolls the account back, so a capped package fails only that row.
          const newUser = grantPackage
            ? await inPackageQueue(() =>
                withTransaction(async () => {
                  const created = await createRowUser();
                  // One package grant per canonical inbox, as on the invite path (freeCredits.ts).
                  if (
                    grantPackage.credits > 0 &&
                    !grantPackage.legacy &&
                    !(await userRepository.claimFreeCreditGrant(created.id))
                  ) {
                    throw new BadRequestError(GRANT_PACKAGE_INBOX_CLAIMED_MESSAGE);
                  }
                  const reservation = await grantPackageRepository.reserveRedemption(grantPackage.id, created.id);
                  if (reservation.outcome === 'refused') {
                    throw new BadRequestError(grantPackageRefusalMessage(reservation.reason));
                  }
                  // Stamped only once the reservation held, in the same transaction as the account.
                  await userRepository.update({ id: created.id, grantPackageId: grantPackage.id });
                  created.grantPackageId = grantPackage.id;
                  return created;
                })
              )
            : await createRowUser();

          createdUserIds.push(newUser.id);
          startingCreditsById.set(newUser.id, startingCredits);

          const lane = await recordAccountLane(newUser);
          await emitSignupFunnelEvents({
            user: { id: newUser.id, ...lane },
            method: 'admin',
            emailVerified: newUser.emailVerified === true,
            creditsGranted: newUser.currentCredits ?? startingCredits,
          });

          // Same merge as invite registration (userService/register.ts): package tags join the row's tags.
          const mergedTags = [...new Set([...(newUser.tags ?? []), ...packageTags, ...(validatedData.tags ?? [])])];
          if (mergedTags.length > 0) {
            newUser.tags = mergedTags;
          }

          // The row's own landing wins over the package's.
          const firstLandingPath =
            sanitizeLandingPath(validatedData.landingPath) ?? sanitizeLandingPath(grantPackage?.landingPath);
          if (firstLandingPath) newUser.firstLandingPath = firstLandingPath;

          await userRepository.update({
            id: newUser.id,
            tags: newUser.tags,
            ...(firstLandingPath ? { firstLandingPath } : {}),
          });

          const brand = process.env.APP_NAME || '';
          const logoUrl = getLogoUrl();
          const loginLink = `${process.env.APP_URL}/login${
            firstLandingPath ? `?redirectTo=${encodeURIComponent(firstLandingPath)}` : ''
          }`;
          const emailBody = `
            <!DOCTYPE html>
            <html>
              <head>
                <style>
                  body {
                    font-family: Arial, sans-serif;
                    line-height: 1.5;
                    color: #333333;
                  }
                  .content {
                    margin: 20px;
                  }
                  .logo {
                    display: block;
                    margin-bottom: 20px;
                  }
                  a {
                    color: #1a82e2;
                  }
                </style>
              </head>
              <body>
                <div class="content">
                  ${buildEmailLogoImg(brand, logoUrl)}
                  <p>Hello ${escapeHtml(newUser.name)},</p>
                  <p>Welcome${brand ? ` to ${brand}` : ''}! Your account has been created.</p>
                  <p>Sign in at the link below — enter your email and we'll send you a one-time sign-in code. No password needed.</p>
                  <p><a href="${loginLink}">${loginLink}</a></p>
                  <p>If you did not request this account, please ignore this email.</p>
                </div>
              </body>
            </html>
          `;

          await EmailEvents.Send.publish({
            to: newUser.email!,
            subject: `Welcome${brand ? ` to ${brand}` : ''} - Sign In`,
            body: emailBody,
          });

          await logEvent(
            {
              userId: req.user.id,
              type: AuthEvents.REGISTER,
              metadata: {},
            },
            { ability: req.ability }
          );

          return {
            success: true,
            email: newUser.email,
            // Passwordless account (no password login); users sign in via OTC.
            user: redactUserSecretsForSelf(newUser),
          };
        } catch (error: any) {
          if (error instanceof z.ZodError) {
            return {
              success: false,
              email: userData.email,
              error: error.issues.map(e => `${e.path.join('.')}: ${e.message}`).join(', '),
            };
          }
          return { success: false, email: userData.email, error: error.message || 'Unknown error' };
        }
      })
    );

    // Rows commit independently, even when later processing fails. One best-effort entry covers
    // every created account so a failed audit write cannot 500 a created batch.
    if (createdUserIds.length > 0) {
      const auditedIds = createdUserIds.slice(0, AUDITED_USER_ID_LIMIT);
      const startingCreditsTotal = [...startingCreditsById.values()].reduce((sum, credits) => sum + credits, 0);
      try {
        await recordAdminActionFromRequest(req, {
          action: 'user.bulk_created',
          target: { kind: 'system', id: 'bulk-create-users', displayName: 'Bulk user import' },
          summary: `bulk created ${createdUserIds.length} user(s)`,
          details: {
            count: createdUserIds.length,
            failedCount: results.filter(r => !r.success).length,
            createdUserIds: auditedIds,
            grantPackageId: grantPackage?.id ?? null,
            credits: startingCreditsTotal,
            startingCreditsTotal,
            startingCreditsByUserId: Object.fromEntries(auditedIds.map(id => [id, startingCreditsById.get(id) ?? 0])),
          },
        });
      } catch (error) {
        req.logger.error('[ADMIN_AUDIT_WRITE_FAILED]', { action: 'user.bulk_created', error });
      }
    }

    // Validates after users are created and invites sent: a bad success row would 500 a batch that
    // succeeded and a retry would hit duplicates, so keep the row schema permissive.
    return respond(res, bulkCreateResponseSchema, {
      success: true,
      results,
    });
  })
);

export const config = {
  api: {
    externalResolver: true,
  },
};

export default handler;
