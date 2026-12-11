import type { KeySpendMeterDb } from '@bike4mind/services/billing/keyMonthlySpendCap';
import { oauthGrantRepository } from '@bike4mind/database/models/auth/OAuthGrantModel';
import { userApiKeyRepository } from '@bike4mind/database/models/auth/UserApiKeyModel';

/** The production repositories for the per-key spend meter (b4m-core/services billing/keyMonthlySpendCap.ts). */
export const keySpendMeterDb: KeySpendMeterDb = {
  userApiKeys: userApiKeyRepository,
  oauthGrants: oauthGrantRepository,
};
