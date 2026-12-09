import { adminSettingsRepository } from '@bike4mind/database/models/infra/ops/AdminSettingsModel';
import { signupProtectionRepository } from '@bike4mind/database/models/auth/SignupProtectionModel';
import { usageEventRepository } from '@bike4mind/database/models/billing/UsageEventModel';
import { userApiKeyRepository } from '@bike4mind/database/models/auth/UserApiKeyModel';
import { userRepository } from '@bike4mind/database/models/auth/UserModel';
import type { Logger } from '@bike4mind/observability';
import { refreshSignupRiskScore as refreshUserSignupRiskScore } from '@bike4mind/services/userService/refreshSignupRiskScore';

/**
 * userService.refreshSignupRiskScore wired to the app's repositories. Called after signup, email
 * verification and API key creation; never throws.
 */
export function refreshSignupRiskScore(userId: string, logger: Pick<Logger, 'warn'>): Promise<void> {
  return refreshUserSignupRiskScore(userId, {
    db: {
      users: userRepository,
      userApiKeys: userApiKeyRepository,
      usageEvents: usageEventRepository,
      adminSettings: adminSettingsRepository,
      signupDomainReviews: signupProtectionRepository,
    },
    logger,
  });
}
