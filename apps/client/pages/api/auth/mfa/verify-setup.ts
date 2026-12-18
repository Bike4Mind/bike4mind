import { baseApi } from '@server/middlewares/baseApi';
import { asyncHandler } from '@server/middlewares/asyncHandler';
import { mfaService } from '@bike4mind/services';
import { userRepository, passkeyCredentialRepository } from '@bike4mind/database';
import { readSignInOrigin } from '@server/auth/signInSecondFactor';
import { completeMfaEnrollment } from '@server/auth/completeMfaEnrollment';
import { resolveRoleAdminPermissions } from '@bike4mind/server-utils/auth/adminRoles';
import { APP_ENROLLMENT_REFUSAL, refuseAppEnrollmentBeforeSecondFactor } from '@server/auth/appEnrollment';
import { redactUserSecretsForSelf, selfUserResponseSchema, type IUser } from '@bike4mind/common';
import { respond } from '@server/utils/respond';
import * as z from 'zod';

const tokenBodySchema = z.object({
  token: z
    .string()
    .trim()
    .regex(/^[A-Z0-9]{6,10}$/i, 'Invalid token format.'),
});

const verifySetupResponseSchema = z.object({
  success: z.boolean(),
  accessToken: z.string(),
  user: selfUserResponseSchema,
});

// Confirms the secret /api/auth/mfa/setup issued. That route requires recent verification for a
// full session; sign-in enrollment under an mfaPending token is exempt (see setup.ts).
const handler = baseApi({ auth: 'jwtOnly' })
  // No rate limiting - using server-side lockout for stronger security
  .post(
    asyncHandler(async (req, res) => {
      const user = req.user;
      const { token: cleanToken } = tokenBodySchema.parse(req.body);

      if (!user) {
        return res.status(401).json({ error: 'User not found' });
      }

      if (readSignInOrigin(req.user)?.createdVia === 'emergency') {
        return res.status(403).json({ error: 'Authenticator enrollment is not available during emergency sign-in.' });
      }

      // Get fresh user data (incl. select:false MFA secrets) to verify setup + check lockout
      const freshUser = await userRepository.findByIdWithMfaSecrets(user.id);
      if (!freshUser) {
        return res.status(404).json({ error: 'User not found in database' });
      }

      if (refuseAppEnrollmentBeforeSecondFactor(req.user, freshUser)) {
        return res.status(403).json({ error: APP_ENROLLMENT_REFUSAL });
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

      // Before any write or the session mint, and outside the try: a lookup failure must leave no
      // session behind and must not be booked as a failed MFA attempt.
      const { roleAdminPermissions = [] } = await resolveRoleAdminPermissions<
        Pick<IUser, 'adminRoleIds' | 'roleAdminPermissions'>
      >({ adminRoleIds: freshUser.adminRoleIds });

      // With no factor configured, any passkey still on file is an orphan of an earlier MFA that a
      // failed cleanup left behind. Purge them so a fresh enrollment never revives them. A
      // passkey-only user adding an app keeps theirs. Orphans predate this app setup, so the purge
      // stops at setupAt: a first-factor passkey registered while the user types the code survives.
      if (!mfaService.userHasMFAConfigured(freshUser)) {
        const setupAt = freshUser.mfa?.setupAt;
        await passkeyCredentialRepository.removeAllForUser(
          freshUser.id,
          setupAt ? { createdBefore: new Date(setupAt) } : undefined
        );
      }

      let setupBody: { success: boolean; accessToken: string };
      let firstLandingPath: string | null;
      let enrolledUser: Awaited<ReturnType<typeof mfaService.verifyMFASetup>>['user'];
      try {
        // verifyMFASetup clears any failed-attempt/lockout state as part of its single
        // secret-preserving write - a separate clear here (built from the not-+selected
        // `result.user`) would wipe the select:false totpSecret/backupCodes and brick MFA.
        const result = await mfaService.verifyMFASetup(freshUser, cleanToken, userRepository);
        const { firstLandingPath: landing, ...tokens } = await completeMfaEnrollment(req, res, freshUser);

        enrolledUser = result.user;
        firstLandingPath = landing;
        setupBody = { success: result.success, ...tokens };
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
        const errMessage = error instanceof Error ? error.message : 'Invalid MFA code';
        return res.status(400).json({
          error: errMessage,
          attemptsRemaining: remainingAttempts,
          failedAttempts: updatedUser?.mfa?.failedAttempts ?? 0,
        });
      }

      // Outside the try: a response-boundary failure is our bug and must not be booked as a failed
      // MFA attempt by the catch above. The permissions were resolved above; this reattaches them to
      // the post-enrollment user without a second role query.
      return respond(res, verifySetupResponseSchema, {
        ...setupBody,
        user: {
          ...redactUserSecretsForSelf(
            await resolveRoleAdminPermissions(enrolledUser, async () => [{ permissions: roleAdminPermissions }])
          ),
          firstLandingPath,
        },
      });
    })
  );

export default handler;
