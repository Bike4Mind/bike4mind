import { setupSpecUser } from './helpers/spec-setup';
import { apiCreateTestUser } from './helpers/api';
import { getTestRunId, getE2ETestId, saveSpecUser } from './helpers/test-users';
import { SKILL_MARKET_IMPORTER_KEY, SKILL_MARKET_OWNER_KEY } from './constants';

// Three non-admin users in one team (skill-market.spec.ts grants it): the project user authors the
// listings as a plain member, the team owner reviews them as an org admin, and the importer is another
// member. None is a platform admin, so the submitter can never review their own version. All three mint
// API keys, so all are trust-approved.
setupSpecUser({
  key: 'skillMarket',
  authFile: 'skill-market-user.json',
  apiKeyTrustApproved: true,
  afterCreate: async ({ request }) => {
    const ID_SUFFIX = [getE2ETestId(), getTestRunId()].filter(Boolean).join('-');
    for (const key of [SKILL_MARKET_OWNER_KEY, SKILL_MARKET_IMPORTER_KEY]) {
      const userConfig = {
        username: `setup-${key}-${ID_SUFFIX}`,
        email: `setup-${key}-${ID_SUFFIX}-e2e@test.com`,
        name: `Setup ${key} ${ID_SUFFIX}`,
        password: `E2eSkillMarketPass123!`,
        isAdmin: false,
        apiKeyTrustApproved: true,
      };
      const result = await apiCreateTestUser(request, userConfig);
      saveSpecUser(key, {
        userId: (result.user.id || result.user._id) as string,
        email: userConfig.email,
        password: userConfig.password,
        accessToken: result.accessToken,
        refreshToken: result.refreshToken,
      });
    }
  },
});
