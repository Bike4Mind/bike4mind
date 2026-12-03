import { ApiKeyScope } from '@bike4mind/common';
import { apiKeyRepository } from '@bike4mind/database/models/auth/ApiKeyModel';
import { listOwnApiKeys } from '@bike4mind/auth/apiKeyService';
import { baseApi } from '@server/middlewares/baseApi';

const handler = baseApi({
  requiredScopes: [ApiKeyScope.API_KEYS_MANAGE, ApiKeyScope.ADMIN],
  grandfatherLegacyKeys: true,
}).get(async (req, res) => {
  const userId = req.user?.id;

  const apiKeys = await listOwnApiKeys(
    userId,
    {
      db: {
        apiKeys: apiKeyRepository,
      },
    },
    {
      obfuscate: true,
    }
  );

  return res.json(apiKeys);
});

export const config = {
  api: {
    externalResolver: true,
  },
};

export default handler;
