import { baseApi } from '@server/middlewares/baseApi';
import { asyncHandler } from '@server/middlewares/asyncHandler';
import { readEnforceMfa } from '@server/auth/signInSecondFactor';
import { requiresOrganizationMfaEnrollment } from '@server/auth/organizationMfa';
import { getMFAStatus } from '@bike4mind/auth/mfaService/status';
import { isMfaEnforcementExempt } from '@bike4mind/auth/mfaService/utils';
import { userRepository } from '@bike4mind/database/models/auth/UserModel';

const handler = baseApi().get(
  asyncHandler(async (req, res) => {
    const user = req.user;
    if (!user) {
      return res.status(401).json({ error: 'User not found' });
    }

    try {
      // Get fresh user data (incl. select:false MFA secrets) for the backup-code count
      const freshUser = await userRepository.findByIdWithMfaSecrets(user.id);
      if (!freshUser) {
        return res.status(404).json({ error: 'User not found in database' });
      }

      const enforceMFA = await readEnforceMfa();

      const status = getMFAStatus({ user: freshUser, enforceMFA });
      // `required` follows the session gate (isMfaEnrollmentOwed); canDisable stays with enforceMFA.
      if (
        !status.required &&
        !isMfaEnforcementExempt(freshUser) &&
        (await requiresOrganizationMfaEnrollment(freshUser))
      ) {
        status.required = true;
      }
      res.json(status);
    } catch (error: any) {
      req.logger.error('Error getting MFA status', { error });
      res.status(500).json({ error: error.message || 'Failed to get MFA status' });
    }
  })
);

export default handler;
