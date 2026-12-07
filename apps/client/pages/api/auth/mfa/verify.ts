import { baseApi } from '@server/middlewares/baseApi';
import { asyncHandler } from '@server/middlewares/asyncHandler';
import { mfaService } from '@bike4mind/services';
import { userRepository } from '@bike4mind/database';
import { completeMfaLogin } from '@server/auth/completeMfaLogin';
import { resolveRoleAdminPermissions } from '@bike4mind/server-utils/auth/adminRoles';
import { redactUserSecretsForSelf, selfUserResponseSchema, type IUser } from '@bike4mind/common';
import { respond } from '@server/utils/respond';
import * as z from 'zod';

const tokenBodySchema = z.object({
  token: z
    .string()
    .trim()
    .regex(/^[A-Z0-9]{6,10}$/i, 'Invalid token format.'),
  rememberDevice: z.boolean().optional(),
});

const verifyResponseSchema = z.object({
  verified: z.literal(true),
  deviceRemembered: z.boolean(),
  accessToken: z.string(),
  user: selfUserResponseSchema,
});

// jwtOnly: a passed challenge mints a full session, so an API key must never reach it (the mfaPending
// JWT still does). Same as passkey/authenticate.ts; see sessionGrantRoutesRejectApiKeys.test.ts.
const handler = baseApi({ auth: 'jwtOnly' })
  // No rate limiting - using 3-strike abort for stronger security
  .post(
    asyncHandler(async (req, res) => {
      const user = req.user;
      const { token: cleanToken, rememberDevice } = tokenBodySchema.parse(req.body);

      if (!user) {
        return res.status(401).json({ error: 'Authentication required.' });
      }

      // Get fresh user data (incl. select:false MFA secrets) to verify the code + check lockout
      const freshUser = await userRepository.findByIdWithMfaSecrets(user.id);
      if (!freshUser) {
        return res.status(400).json({ error: 'User not found.' });
      }

      // Server-side lockout check (can't be bypassed by refresh/cancel)
      if (mfaService.isUserLockedOut(freshUser)) {
        const remainingMinutes = mfaService.getLockoutTimeRemaining(freshUser);
        return res.status(423).json({
          error: `Too many failed attempts. Please try again in ${remainingMinutes} minutes.`,
          lockedUntil: freshUser.mfa?.lockedUntil,
          remainingMinutes,
        });
      }

      // Before the code is checked and the session minted, and outside the try: a lookup failure
      // must leave no session behind and must not be booked as a failed MFA attempt.
      const { roleAdminPermissions = [] } = await resolveRoleAdminPermissions<
        Pick<IUser, 'adminRoleIds' | 'roleAdminPermissions'>
      >({ adminRoleIds: freshUser.adminRoleIds });

      let loginBody: { deviceRemembered: boolean; accessToken: string };
      let firstLandingPath: string | null = null;
      let loggedInUser: Awaited<ReturnType<typeof mfaService.verifyMFA>>['user'];
      try {
        if (!mfaService.userHasMFAConfigured(freshUser)) {
          return res.status(400).json({ error: 'MFA is not enabled for this user.' });
        }

        // verifyMFA clears any failed-attempt/lockout state as part of its single
        // secret-preserving write - a separate clear here (built from the not-+selected
        // `result.user`) would wipe the select:false totpSecret/backupCodes.
        const result = await mfaService.verifyMFA({ user: freshUser, token: cleanToken }, userRepository);

        const login = await completeMfaLogin(req, res, result.user, { rememberDevice });
        const { accessToken, deviceRemembered } = login;
        firstLandingPath = login.firstLandingPath;

        loggedInUser = result.user;
        loginBody = { deviceRemembered, accessToken };
      } catch (error: unknown) {
        // A code checked by mfaService was counted before it was compared; anything else is counted now.
        const updatedUser = await mfaService.recordFailedMfaAttempt(error, freshUser.id, userRepository);

        if (updatedUser && mfaService.isUserLockedOut(updatedUser)) {
          const remainingMinutes = mfaService.getLockoutTimeRemaining(updatedUser);
          return res.status(423).json({
            error: `Too many failed attempts. Please try again in ${remainingMinutes} minutes.`,
            lockedUntil: updatedUser.mfa?.lockedUntil,
            remainingMinutes,
          });
        }

        const remainingAttempts = mfaService.MAX_FAILED_ATTEMPTS - (updatedUser?.mfa?.failedAttempts ?? 0);
        const errMessage = error instanceof Error ? error.message : 'MFA verification failed';
        return res.status(400).json({
          error: errMessage,
          attemptsRemaining: remainingAttempts,
          failedAttempts: updatedUser?.mfa?.failedAttempts ?? 0,
        });
      }

      // Outside the try: a response-boundary failure is our bug and must not be booked as a failed
      // MFA attempt by the catch above. The permissions were resolved above; this reattaches them to
      // the post-verification user without a second role query.
      return respond(res, verifyResponseSchema, {
        verified: true,
        ...loginBody,
        user: {
          ...redactUserSecretsForSelf(
            await resolveRoleAdminPermissions(loggedInUser, async () => [{ permissions: roleAdminPermissions }])
          ),
          firstLandingPath,
        },
      });
    })
  );

export default handler;
